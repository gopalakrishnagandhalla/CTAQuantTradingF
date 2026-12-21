import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateLiquidityAndSlippage } from '../server/engines/liquidity.ts';
import { evaluateFundingConfirmation } from '../server/engines/funding.ts';
import { runTechnicalAnalysis } from '../server/engines/indicators.ts';
import {
  DEFAULT_REGIME_POLICY,
  evaluateHierarchicalMarketRegime,
  evaluateMarketRegime,
  isDirectionAllowedInHierarchicalRegime,
  isDirectionAllowedInRegime,
} from '../server/engines/marketRegime.ts';
import { evaluateMtfConfirmation } from '../server/engines/mtf.ts';
import { evaluateConfluence } from '../server/engines/confluence.ts';
import { buildResearchSetup } from '../server/engines/riskSetup.ts';
import { computeAutomatedSignalPerformance } from '../server/engines/signalPerformanceEngine.ts';
import { evaluateCandidatePipelineFromSnapshot } from '../server/engines/signalPipeline.ts';
import { analyzeMarketStructure } from '../server/engines/structure.ts';
import { validateMarketDataQuality } from '../server/engines/dataQuality.ts';
import { runIndependentResearchVerification } from '../server/engines/verifier.ts';
import {
  DEFAULT_AUTO_SIGNAL_CONFIG,
  validateAutoSignalConfig,
} from '../server/storage/signalConfigStore.ts';
import {
  SUPPORTED_EXCHANGES,
  TIMEFRAME_MS,
  type AutomatedCandidateDescriptor,
  type AutoSignalConfig,
  type EntryPrecisionResult,
  type ExchangeId,
  type FundingSnapshot,
  type NormalizedContract,
  type OhlcvCandle,
  type OrderBookSnapshot,
  type PublishedResearchSignal,
  type Timeframe,
} from '../src/types/market.ts';

type CandlePattern =
  | 'BULL_TREND'
  | 'BULL_TREND_WEAK'
  | 'BEAR_TREND'
  | 'SIDEWAYS'
  | 'HIGH_VOL'
  | 'LOW_VOL'
  | 'TRANSITION';

function buildCandles(
  count: number,
  nowMs: number,
  mode: CandlePattern,
  timeframe: Timeframe = '1h'
): OhlcvCandle[] {
  const stepMs = TIMEFRAME_MS[timeframe];
  const start = nowMs - count * stepMs;
  const candles: OhlcvCandle[] = [];
  let price = mode === 'BEAR_TREND' ? 400 : mode === 'TRANSITION' ? 300 : 100;

  for (let i = 0; i < count; i += 1) {
    const open = price;
    let delta = 0;
    let wick = 0.25;

    if (mode === 'BULL_TREND') {
      const wave = i % 10;
      delta = wave < 7 ? 1.8 : -0.5;
      wick = 0.3;
    } else if (mode === 'BULL_TREND_WEAK') {
      // Mild upward drift that keeps ADX modest (< 24) and efficiency lower (~0.25-0.31)
      const wave = i % 8;
      delta = wave < 5 ? 0.95 : -0.65;
      wick = 0.45;
    } else if (mode === 'BEAR_TREND') {
      const wave = i % 10;
      delta = wave < 7 ? -1.8 : 0.5;
      wick = 0.3;
    } else if (mode === 'SIDEWAYS') {
      // Symmetric tight box oscillation keeps ADX < 15, efficiency < 0.2, and EMA mixed
      delta = i % 4 < 2 ? 0.55 : -0.55;
      wick = 0.2;
    } else if (mode === 'HIGH_VOL') {
      const lateSpike = i >= count - 12;
      delta = lateSpike ? (i % 2 === 0 ? 7.5 : -6.8) : i % 2 === 0 ? 0.35 : -0.32;
      wick = lateSpike ? 4.5 : 0.2;
    } else if (mode === 'LOW_VOL') {
      const early = i < count - 40;
      delta = early ? (i % 2 === 0 ? 1.8 : -1.8) : i % 2 === 0 ? 0.04 : -0.04;
      wick = early ? 1.2 : 0.03;
    } else if (mode === 'TRANSITION') {
      // Strong uptrend establishing high ADX, followed by a sharp 12-bar pullback reversing EMA20 slope
      // while EMA20 stays above EMA50 -> MIXED EMA alignment with ADX >= 20 => TRANSITION_UNCERTAIN
      if (i < count - 12) {
        const wave = i % 10;
        delta = wave < 7 ? 1.5 : -0.35;
        wick = 0.3;
      } else {
        delta = -1.6;
        wick = 0.35;
      }
    }

    const close = Math.max(5, open + delta);
    const high = Math.max(open, close) + wick;
    const low = Math.max(1, Math.min(open, close) - wick);
    const openTime = start + i * stepMs;

    candles.push({
      openTime,
      closeTime: openTime + stepMs - 1,
      open,
      high,
      low,
      close,
      volume: mode === 'HIGH_VOL' && i >= count - 12 ? 5000 : 1200 + (i % 5) * 150,
      quoteVolume: (1200 + (i % 5) * 150) * close,
      isClosed: true,
    });
    price = close;
  }

  return candles;
}

function buildSyntheticTrendCandles(params: {
  count: number;
  timeframe: Timeframe;
  direction: 'UP' | 'DOWN';
  nowMs: number;
}): OhlcvCandle[] {
  const { count, timeframe, direction, nowMs } = params;
  const tfMs = TIMEFRAME_MS[timeframe];
  const lastClosedOpen = nowMs - 15_000 - tfMs;
  const start = lastClosedOpen - (count - 1) * tfMs;
  const candles: OhlcvCandle[] = [];
  const sign = direction === 'UP' ? 1 : -1;
  let price = direction === 'UP' ? 200 : 300;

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
    candles.push({
      openTime,
      closeTime,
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

  const interimStruct = analyzeMarketStructure(candles);
  const refLevel =
    direction === 'UP'
      ? (interimStruct.recentSwingHigh?.price ?? price + 1.5)
      : (interimStruct.recentSwingLow?.price ?? price - 1.5);

  const b1Open = price;
  const b1Close = direction === 'UP' ? Math.max(price + 1.2, refLevel + 1.1) : Math.min(price - 1.2, refLevel - 1.1);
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
  candles.push({
    openTime: start + (mainCount + 2) * tfMs,
    closeTime: start + (mainCount + 3) * tfMs,
    open: b3Open,
    high: Math.max(b3Open, b3Close) + 0.35,
    low: Math.min(b3Open, b3Close) - 0.35,
    close: b3Close,
    volume: 1850,
    quoteVolume: 1850 * b3Close,
    isClosed: true,
  });

  return candles;
}

function makeVenueSnapshot(exchange: ExchangeId, base: string, mid: number, nowMs: number) {
  const symbol = exchange === 'okx' ? `${base}-USDT-SWAP` : `${base}USDT`;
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
    tickSize: 0.01,
    quantityStep: 0.01,
    minOrderQty: 0.01,
    maxOrderQty: 100000,
    minNotional: 5,
    verified: true,
    verificationIssues: [],
    source: 'SYNTHETIC_TEST_FIXTURE',
    fetchedAt: new Date(nowMs).toISOString(),
  };
  const bid = Number((mid * 0.99995).toFixed(4));
  const ask = Number((mid * 1.00005).toFixed(4));
  const orderBook: OrderBookSnapshot = {
    exchange,
    exchangeSymbol: symbol,
    bids: [
      { price: bid, rawQuantity: 2500, baseQuantity: 2500, quoteNotional: bid * 2500 },
      { price: Number((bid * 0.9995).toFixed(4)), rawQuantity: 2500, baseQuantity: 2500, quoteNotional: bid * 2500 },
    ],
    asks: [
      { price: ask, rawQuantity: 2500, baseQuantity: 2500, quoteNotional: ask * 2500 },
      { price: Number((ask * 1.0005).toFixed(4)), rawQuantity: 2500, baseQuantity: 2500, quoteNotional: ask * 2500 },
    ],
    exchangeTimestamp: nowMs - 250,
    fetchedAt: new Date(nowMs).toISOString(),
    ageMs: 250,
    quantityUnit: 'BASE',
    contractMultiplier: 1,
    quantityNormalized: true,
    source: 'SYNTHETIC_TEST_FIXTURE',
  };
  const funding: FundingSnapshot = {
    exchange,
    exchangeSymbol: symbol,
    fundingRate: 0.0001,
    nextFundingTime: nowMs + 4 * 3600_000,
    fundingIntervalHours: 8,
    exchangeTimestamp: nowMs - 250,
    fetchedAt: new Date(nowMs).toISOString(),
    source: 'SYNTHETIC_TEST_FIXTURE',
  };
  return { exchange, contract, orderBook, funding };
}

function makeCandidateDescriptor(base: string, nowMs: number): AutomatedCandidateDescriptor {
  return {
    canonicalAssetId: base,
    assetName: `${base} Network`,
    profiles: ['MAJOR_COINS'],
    eligible: true,
    marketCapUsd: 100_000_000_000,
    volume24hUsd: 5_000_000_000,
    currentPrice: 200,
    priceChange24hPct: 2.1,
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

// ---------------------------------------------------------------------------
// Baseline Single-Timeframe Regime Tests
// ---------------------------------------------------------------------------

test('Phase 2 Market Regime: detects STRONG_BULLISH_TREND and permits LONG only', () => {
  const nowMs = Date.UTC(2026, 6, 10, 12, 0, 0);
  const candles = buildCandles(160, nowMs, 'BULL_TREND', '1h');
  const technical = runTechnicalAnalysis(candles);
  const structure = analyzeMarketStructure(candles);

  const regime = evaluateMarketRegime({
    closedCandles: candles,
    technical,
    structure,
    timeframe: '1h',
    nowMs,
    enforceFreshness: true,
  });

  assert.equal(regime.regime, 'STRONG_BULLISH_TREND');
  assert.ok(regime.confidenceScore >= 60);
  assert.equal(regime.directionalSuitable, true);
  assert.deepEqual(regime.allowedDirections, ['LONG']);
  assert.equal(regime.dataFreshness.status, 'PASS');
  assert.equal(isDirectionAllowedInRegime(regime, 'LONG').allowed, true);
  assert.equal(isDirectionAllowedInRegime(regime, 'SHORT').allowed, false);
});

test('Phase 2 Market Regime: detects STRONG_BEARISH_TREND and permits SHORT only', () => {
  const nowMs = Date.UTC(2026, 6, 10, 12, 0, 0);
  const candles = buildCandles(160, nowMs, 'BEAR_TREND', '1h');
  const technical = runTechnicalAnalysis(candles);
  const structure = analyzeMarketStructure(candles);

  const regime = evaluateMarketRegime({
    closedCandles: candles,
    technical,
    structure,
    timeframe: '1h',
    nowMs,
    enforceFreshness: true,
  });

  assert.equal(regime.regime, 'STRONG_BEARISH_TREND');
  assert.equal(regime.directionalSuitable, true);
  assert.deepEqual(regime.allowedDirections, ['SHORT']);
  assert.equal(isDirectionAllowedInRegime(regime, 'SHORT').allowed, true);
  assert.equal(isDirectionAllowedInRegime(regime, 'LONG').allowed, false);
});

test('Phase 2 Market Regime: suppresses directional entries in SIDEWAYS_RANGE, HIGH_VOLATILITY, and LOW_VOLATILITY', () => {
  const nowMs = Date.UTC(2026, 6, 10, 12, 0, 0);

  const sideways = evaluateMarketRegime({
    closedCandles: buildCandles(160, nowMs, 'SIDEWAYS', '1h'),
    timeframe: '1h',
    nowMs,
  });
  assert.equal(sideways.regime, 'SIDEWAYS_RANGE');
  assert.equal(sideways.directionalSuitable, false);
  assert.deepEqual(sideways.allowedDirections, []);

  const highVol = evaluateMarketRegime({
    closedCandles: buildCandles(160, nowMs, 'HIGH_VOL', '1h'),
    timeframe: '1h',
    nowMs,
  });
  assert.equal(highVol.regime, 'HIGH_VOLATILITY');
  assert.equal(highVol.directionalSuitable, false);
  assert.deepEqual(highVol.allowedDirections, []);

  const lowVol = evaluateMarketRegime({
    closedCandles: buildCandles(160, nowMs, 'LOW_VOL', '1h'),
    timeframe: '1h',
    nowMs,
  });
  assert.equal(lowVol.regime, 'LOW_VOLATILITY');
  assert.equal(lowVol.directionalSuitable, false);
  assert.deepEqual(lowVol.allowedDirections, []);
});

test('Phase 2 Market Regime: fails closed on insufficient or stale candle data', () => {
  const nowMs = Date.UTC(2026, 6, 10, 12, 0, 0);
  const shortCandles = buildCandles(30, nowMs, 'BULL_TREND', '1h');
  const blocked = evaluateMarketRegime({
    closedCandles: shortCandles,
    timeframe: '1h',
    nowMs,
    enforceFreshness: true,
  });
  assert.equal(blocked.regime, 'TRANSITION_UNCERTAIN');
  assert.equal(blocked.dataFreshness.status, 'BLOCKED');
  assert.equal(blocked.directionalSuitable, false);
  assert.equal(blocked.confidenceScore, 0);

  const staleCandles = buildCandles(120, nowMs - 8 * TIMEFRAME_MS['1h'], 'BULL_TREND', '1h');
  const stale = evaluateMarketRegime({
    closedCandles: staleCandles,
    timeframe: '1h',
    nowMs,
    enforceFreshness: true,
  });
  assert.equal(stale.dataFreshness.status, 'FAIL');
  assert.equal(stale.directionalSuitable, false);
  assert.deepEqual(stale.allowedDirections, []);
});

// ---------------------------------------------------------------------------
// Hierarchical 15M / 1H / 4H Market Regime Engine Tests (All 11+ Scenarios)
// ---------------------------------------------------------------------------

test('Hierarchical Regime (Scenario 1): All bullish (15m, 1h, 4h) -> ALLOW_LONG across STRICT, BALANCED, ADAPTIVE', () => {
  const nowMs = Date.UTC(2026, 7, 1, 12, 0, 0);
  const candles15m = buildCandles(160, nowMs, 'BULL_TREND', '15m');
  const candles1h = buildCandles(160, nowMs, 'BULL_TREND', '1h');
  const candles4h = buildCandles(160, nowMs, 'BULL_TREND', '4h');

  assert.equal(DEFAULT_REGIME_POLICY, 'BALANCED');

  for (const policyMode of ['STRICT', 'BALANCED', 'ADAPTIVE'] as const) {
    const res = evaluateHierarchicalMarketRegime({
      candles15m,
      candles1h,
      candles4h,
      policyMode,
      nowMs,
    });

    assert.equal(res.policyMode, policyMode);
    assert.equal(res.decision, 'ALLOW_LONG');
    assert.equal(res.status, 'PASS');
    assert.equal(res.dataStatus, 'PASS');
    assert.equal(res.effectiveAllowed, true);
    assert.deepEqual(res.allowedDirections, ['LONG']);
    assert.equal(res.htfAlignment, 'ALIGNED_BULLISH');
    assert.equal(res.strictConfirmationRequired, false);
    assert.equal(res.tf15m.assessment.regime, 'STRONG_BULLISH_TREND');
    assert.equal(res.tf1h.assessment.regime, 'STRONG_BULLISH_TREND');
    assert.equal(res.tf4h.assessment.regime, 'STRONG_BULLISH_TREND');
    assert.equal(res.tf15m.alignedWithDecision, true);
    assert.equal(res.tf1h.alignedWithDecision, true);
    assert.equal(res.tf4h.alignedWithDecision, true);
    assert.equal(res.blockingReasons.length, 0);
    assert.ok(res.evidenceSummary.length >= 4);
    assert.notEqual(res.tf15m.assessment.supportingEvidence.ema20, null);
    assert.notEqual(res.tf15m.assessment.supportingEvidence.ema50, null);
    assert.equal(isDirectionAllowedInHierarchicalRegime(res, 'LONG').allowed, true);
    assert.equal(isDirectionAllowedInHierarchicalRegime(res, 'SHORT').allowed, false);
  }
});

test('Hierarchical Regime (Scenario 2): All bearish (15m, 1h, 4h) -> ALLOW_SHORT across STRICT, BALANCED, ADAPTIVE', () => {
  const nowMs = Date.UTC(2026, 7, 1, 12, 0, 0);
  const candles15m = buildCandles(160, nowMs, 'BEAR_TREND', '15m');
  const candles1h = buildCandles(160, nowMs, 'BEAR_TREND', '1h');
  const candles4h = buildCandles(160, nowMs, 'BEAR_TREND', '4h');

  for (const policyMode of ['STRICT', 'BALANCED', 'ADAPTIVE'] as const) {
    const res = evaluateHierarchicalMarketRegime({
      candles15m,
      candles1h,
      candles4h,
      policyMode,
      nowMs,
    });

    assert.equal(res.decision, 'ALLOW_SHORT');
    assert.equal(res.status, 'PASS');
    assert.deepEqual(res.allowedDirections, ['SHORT']);
    assert.equal(res.htfAlignment, 'ALIGNED_BEARISH');
    assert.equal(res.tf15m.assessment.regime, 'STRONG_BEARISH_TREND');
    assert.equal(res.tf1h.assessment.regime, 'STRONG_BEARISH_TREND');
    assert.equal(res.tf4h.assessment.regime, 'STRONG_BEARISH_TREND');
    assert.equal(isDirectionAllowedInHierarchicalRegime(res, 'SHORT').allowed, true);
    assert.equal(isDirectionAllowedInHierarchicalRegime(res, 'LONG').allowed, false);
  }
});

test('Hierarchical Regime (Scenario 3): 15M bullish bounce against 1H bearish & 4H bearish -> BLOCKED', () => {
  const nowMs = Date.UTC(2026, 7, 1, 12, 0, 0);
  const candles15m = buildCandles(160, nowMs, 'BULL_TREND', '15m');
  const candles1h = buildCandles(160, nowMs, 'BEAR_TREND', '1h');
  const candles4h = buildCandles(160, nowMs, 'BEAR_TREND', '4h');

  for (const policyMode of ['STRICT', 'BALANCED', 'ADAPTIVE'] as const) {
    const res = evaluateHierarchicalMarketRegime({
      candles15m,
      candles1h,
      candles4h,
      policyMode,
      nowMs,
    });

    assert.equal(res.decision, 'BLOCKED');
    assert.equal(res.status, 'FAIL');
    assert.equal(res.effectiveAllowed, false);
    assert.deepEqual(res.allowedDirections, []);
    assert.equal(res.htfAlignment, 'ALIGNED_BEARISH');
    assert.equal(res.tf15m.assessment.regime, 'STRONG_BULLISH_TREND');
    assert.equal(res.tf1h.assessment.regime, 'STRONG_BEARISH_TREND');
    assert.equal(res.tf4h.assessment.regime, 'STRONG_BEARISH_TREND');
    assert.ok(res.blockingReasons.some((r) => r.includes('conflicts with 15M confirmation')));
    assert.equal(isDirectionAllowedInHierarchicalRegime(res, 'LONG').allowed, false);
  }
});

test('Hierarchical Regime (Scenario 4): 15M bearish pullback against 1H bullish & 4H bullish -> BLOCKED', () => {
  const nowMs = Date.UTC(2026, 7, 1, 12, 0, 0);
  const candles15m = buildCandles(160, nowMs, 'BEAR_TREND', '15m');
  const candles1h = buildCandles(160, nowMs, 'BULL_TREND', '1h');
  const candles4h = buildCandles(160, nowMs, 'BULL_TREND', '4h');

  for (const policyMode of ['STRICT', 'BALANCED', 'ADAPTIVE'] as const) {
    const res = evaluateHierarchicalMarketRegime({
      candles15m,
      candles1h,
      candles4h,
      policyMode,
      nowMs,
    });

    assert.equal(res.decision, 'BLOCKED');
    assert.equal(res.status, 'FAIL');
    assert.equal(res.effectiveAllowed, false);
    assert.equal(res.htfAlignment, 'ALIGNED_BULLISH');
    assert.ok(res.blockingReasons.length > 0);
    assert.equal(isDirectionAllowedInHierarchicalRegime(res, 'SHORT').allowed, false);
  }
});

test('Hierarchical Regime (Scenario 5): 1H aligned, 4H neutral/transitional -> STRICT blocks, BALANCED requires strict confirmation, ADAPTIVE adapts', () => {
  const nowMs = Date.UTC(2026, 7, 1, 12, 0, 0);
  const strong15m = buildCandles(160, nowMs, 'BULL_TREND', '15m');
  const weak15m = buildCandles(160, nowMs, 'BULL_TREND_WEAK', '15m');
  const bullish1h = buildCandles(160, nowMs, 'BULL_TREND', '1h');
  const neutral4h = buildCandles(160, nowMs, 'TRANSITION', '4h');

  // Verify fixture indeed classifies 4h as TRANSITION_UNCERTAIN
  const check4h = evaluateMarketRegime({
    closedCandles: neutral4h,
    timeframe: '4h',
    nowMs,
    enforceFreshness: true,
  });
  assert.equal(check4h.regime, 'TRANSITION_UNCERTAIN');

  // Default PRIMARY_1H_CONFIRM_15M_OPTIONAL_4H: 4H neutral NEVER blocks valid 1H + 15M trend
  const defaultNeutral4h = evaluateHierarchicalMarketRegime({
    candles15m: strong15m,
    candles1h: bullish1h,
    candles4h: neutral4h,
    policyMode: 'STRICT',
    nowMs,
  });
  assert.equal(defaultNeutral4h.decision, 'ALLOW_LONG');
  assert.equal(defaultNeutral4h.htfAlignment, 'NEUTRAL_4H');
  assert.equal(defaultNeutral4h.strictConfirmationRequired, false);

  // Opt-in LEGACY_MANDATORY_4H preserves historical A/B comparison behavior
  const legacyStrictRes = evaluateHierarchicalMarketRegime({
    candles15m: strong15m,
    candles1h: bullish1h,
    candles4h: neutral4h,
    policyMode: 'STRICT',
    trendPolicy: 'LEGACY_MANDATORY_4H',
    nowMs,
  });
  assert.equal(legacyStrictRes.decision, 'BLOCKED');
  assert.ok(legacyStrictRes.blockingReasons.some((r) => r.includes('STRICT policy blocks')));

  const legacyBalancedStrong = evaluateHierarchicalMarketRegime({
    candles15m: strong15m,
    candles1h: bullish1h,
    candles4h: neutral4h,
    policyMode: 'BALANCED',
    trendPolicy: 'LEGACY_MANDATORY_4H',
    nowMs,
  });
  assert.equal(legacyBalancedStrong.strictConfirmationRequired, true);
  assert.equal(legacyBalancedStrong.decision, 'ALLOW_LONG');

  const makeEntryPrecision = (opts: {
    retestConfirmed: boolean;
    bosConfirmed: boolean;
    momentumConfirmed: boolean;
    volumeConfirmed: boolean;
  }): EntryPrecisionResult => ({
    state: 'ENTRY_READY',
    candidateDirection: 'LONG',
    entryReady: true,
    status: 'PASS',
    referenceEntry: 200,
    entryZoneLow: 199,
    entryZoneHigh: 201,
    currentMarketPrice: 200,
    entryDeviationPct: 0.1,
    maxEntryDeviationPct: 0.75,
    confirmations: [],
    breakoutConfirmed: true,
    retestConfirmed: opts.retestConfirmed,
    bosConfirmed: opts.bosConfirmed,
    chochConfirmed: false,
    volumeConfirmed: opts.volumeConfirmed,
    momentumConfirmed: opts.momentumConfirmed,
    htfBiasAligned: true,
    entryZoneValid: true,
    entryDeviationValid: true,
    reasons: [],
    evaluatedAt: new Date(nowMs).toISOString(),
  });

  const strictEpGateFail = isDirectionAllowedInHierarchicalRegime(legacyBalancedStrong, 'LONG', {
    entryPrecision: makeEntryPrecision({
      retestConfirmed: false,
      bosConfirmed: true,
      momentumConfirmed: false,
      volumeConfirmed: false,
    }),
  });
  assert.equal(strictEpGateFail.allowed, false);
  assert.equal(strictEpGateFail.status, 'FAIL');

  const strictEpGatePass = isDirectionAllowedInHierarchicalRegime(legacyBalancedStrong, 'LONG', {
    entryPrecision: makeEntryPrecision({
      retestConfirmed: true,
      bosConfirmed: true,
      momentumConfirmed: true,
      volumeConfirmed: true,
    }),
  });
  assert.equal(strictEpGatePass.allowed, true);

  const legacyBalancedWeak = evaluateHierarchicalMarketRegime({
    candles15m: weak15m,
    candles1h: bullish1h,
    candles4h: neutral4h,
    policyMode: 'BALANCED',
    trendPolicy: 'LEGACY_MANDATORY_4H',
    nowMs,
  });
  assert.equal(legacyBalancedWeak.decision, 'BLOCKED');
  assert.equal(legacyBalancedWeak.strictConfirmationRequired, true);
  assert.ok(legacyBalancedWeak.blockingReasons.some((r) => r.includes('failed strict confirmation')));

  const legacyAdaptiveRes = evaluateHierarchicalMarketRegime({
    candles15m: strong15m,
    candles1h: bullish1h,
    candles4h: neutral4h,
    policyMode: 'ADAPTIVE',
    trendPolicy: 'LEGACY_MANDATORY_4H',
    nowMs,
  });
  assert.equal(legacyAdaptiveRes.decision, 'ALLOW_LONG');
  assert.equal(legacyAdaptiveRes.strictConfirmationRequired, true);
});

test('Hierarchical Regime (Scenario 6): 4H opposing trend is OPTIONAL context in default mode (blocks only in LEGACY_MANDATORY_4H)', () => {
  const nowMs = Date.UTC(2026, 7, 1, 12, 0, 0);
  const candles15m = buildCandles(160, nowMs, 'BULL_TREND', '15m');
  const candles1h = buildCandles(160, nowMs, 'BULL_TREND', '1h');
  const candles4h = buildCandles(160, nowMs, 'BEAR_TREND', '4h');

  for (const policyMode of ['STRICT', 'BALANCED', 'ADAPTIVE'] as const) {
    const res = evaluateHierarchicalMarketRegime({
      candles15m,
      candles1h,
      candles4h,
      policyMode,
      nowMs,
    });

    assert.equal(res.decision, 'ALLOW_LONG');
    assert.equal(res.htfAlignment, 'CONFLICTING_HTF');
    assert.equal(res.tf4h.isOptionalContext, true);
    assert.equal(res.blockingReasons.length, 0);

    const legacy = evaluateHierarchicalMarketRegime({
      candles15m,
      candles1h,
      candles4h,
      policyMode,
      trendPolicy: 'LEGACY_MANDATORY_4H',
      nowMs,
    });
    assert.equal(legacy.decision, 'BLOCKED');
    assert.ok(legacy.blockingReasons.some((r) => r.includes('4H opposite directional trend')));
  }
});

test('Hierarchical Regime (Scenario 7): Regime transition on 1H blocks STRICT and default BALANCED', () => {
  const nowMs = Date.UTC(2026, 7, 1, 12, 0, 0);
  const candles15m = buildCandles(160, nowMs, 'BULL_TREND', '15m');
  const candles1hTransition = buildCandles(160, nowMs, 'TRANSITION', '1h');
  const candles4h = buildCandles(160, nowMs, 'BULL_TREND', '4h');

  for (const policyMode of ['STRICT', 'BALANCED'] as const) {
    const res = evaluateHierarchicalMarketRegime({
      candles15m,
      candles1h: candles1hTransition,
      candles4h,
      policyMode,
      nowMs,
    });

    assert.equal(res.decision, 'BLOCKED');
    assert.equal(res.tf1h.assessment.regime, 'TRANSITION_UNCERTAIN');
    assert.ok(res.blockingReasons.some((r) => r.includes('1H primary trend is TRANSITION_UNCERTAIN')));
  }
});

test('Hierarchical Regime (Scenario 8): Missing 1H blocks fail-closed; missing 4H is optional non-blocking', () => {
  const nowMs = Date.UTC(2026, 7, 1, 12, 0, 0);
  const candles15m = buildCandles(160, nowMs, 'BULL_TREND', '15m');
  const candles1h = buildCandles(160, nowMs, 'BULL_TREND', '1h');
  const candles4h = buildCandles(160, nowMs, 'BULL_TREND', '4h');

  const missing4h = evaluateHierarchicalMarketRegime({
    candles15m,
    candles1h,
    candles4h: [],
    nowMs,
  });
  assert.equal(missing4h.decision, 'ALLOW_LONG');
  assert.equal(missing4h.status, 'PASS');
  assert.equal(missing4h.dataStatus, 'PASS');
  assert.equal(missing4h.htfAlignment, 'UNAVAILABLE');
  assert.equal(missing4h.tf4h.isOptionalContext, true);

  const missing4hLegacy = evaluateHierarchicalMarketRegime({
    candles15m,
    candles1h,
    candles4h: [],
    trendPolicy: 'LEGACY_MANDATORY_4H',
    nowMs,
  });
  assert.equal(missing4hLegacy.decision, 'BLOCKED');
  assert.equal(missing4hLegacy.dataStatus, 'BLOCKED');

  const missing1h = evaluateHierarchicalMarketRegime({
    candles15m,
    candles1h: null,
    candles4h,
    error1h: 'OKX 1h timeout',
    nowMs,
  });
  assert.equal(missing1h.decision, 'BLOCKED');
  assert.equal(missing1h.status, 'BLOCKED');
  assert.equal(missing1h.dataStatus, 'BLOCKED');
  assert.ok(missing1h.blockingReasons.some((r) => r.includes('1H data')));
});

test('Hierarchical Regime (Scenario 9): Stale 4H is optional non-blocking (blocks in LEGACY_MANDATORY_4H)', () => {
  const nowMs = Date.UTC(2026, 7, 1, 12, 0, 0);
  const candles15m = buildCandles(160, nowMs, 'BULL_TREND', '15m');
  const candles1h = buildCandles(160, nowMs, 'BULL_TREND', '1h');
  const stale4h = buildCandles(120, nowMs - 16 * TIMEFRAME_MS['4h'], 'BULL_TREND', '4h');

  const res = evaluateHierarchicalMarketRegime({
    candles15m,
    candles1h,
    candles4h: stale4h,
    nowMs,
  });
  assert.equal(res.decision, 'ALLOW_LONG');
  assert.equal(res.status, 'PASS');
  assert.equal(res.dataStatus, 'PASS');
  assert.equal(res.tf4h.assessment.dataFreshness.status, 'BLOCKED');

  const legacy = evaluateHierarchicalMarketRegime({
    candles15m,
    candles1h,
    candles4h: stale4h,
    trendPolicy: 'LEGACY_MANDATORY_4H',
    nowMs,
  });
  assert.equal(legacy.decision, 'BLOCKED');
  assert.equal(legacy.dataStatus, 'BLOCKED');
});

test('Hierarchical Regime (Scenario 10): High volatility on 15M or 1H blocks; 4H high volatility is optional context', () => {
  const nowMs = Date.UTC(2026, 7, 1, 12, 0, 0);
  const bull15m = buildCandles(160, nowMs, 'BULL_TREND', '15m');
  const bull1h = buildCandles(160, nowMs, 'BULL_TREND', '1h');
  const bull4h = buildCandles(160, nowMs, 'BULL_TREND', '4h');
  const highVol15m = buildCandles(160, nowMs, 'HIGH_VOL', '15m');
  const highVol4h = buildCandles(160, nowMs, 'HIGH_VOL', '4h');

  const res15 = evaluateHierarchicalMarketRegime({
    candles15m: highVol15m,
    candles1h: bull1h,
    candles4h: bull4h,
    nowMs,
  });
  assert.equal(res15.decision, 'BLOCKED');
  assert.equal(res15.tf15m.assessment.regime, 'HIGH_VOLATILITY');
  assert.ok(res15.blockingReasons.some((r) => r.includes('HIGH_VOLATILITY')));

  const res4h = evaluateHierarchicalMarketRegime({
    candles15m: bull15m,
    candles1h: bull1h,
    candles4h: highVol4h,
    nowMs,
  });
  assert.equal(res4h.decision, 'ALLOW_LONG');
  assert.equal(res4h.tf4h.assessment.regime, 'HIGH_VOLATILITY');
  assert.equal(res4h.tf4h.isOptionalContext, true);
});

test('Hierarchical Regime (Scenario 11): Sideways market on 15M or 1H blocks; 4H sideways is optional context', () => {
  const nowMs = Date.UTC(2026, 7, 1, 12, 0, 0);
  const bull15m = buildCandles(160, nowMs, 'BULL_TREND', '15m');
  const bull1h = buildCandles(160, nowMs, 'BULL_TREND', '1h');
  const bull4h = buildCandles(160, nowMs, 'BULL_TREND', '4h');
  const sideways1h = buildCandles(160, nowMs, 'SIDEWAYS', '1h');
  const sideways4h = buildCandles(160, nowMs, 'SIDEWAYS', '4h');

  const res1h = evaluateHierarchicalMarketRegime({
    candles15m: bull15m,
    candles1h: sideways1h,
    candles4h: bull4h,
    nowMs,
  });
  assert.equal(res1h.decision, 'BLOCKED');
  assert.equal(res1h.tf1h.assessment.regime, 'SIDEWAYS_RANGE');
  assert.ok(res1h.blockingReasons.some((r) => r.includes('SIDEWAYS_RANGE')));

  const res4h = evaluateHierarchicalMarketRegime({
    candles15m: bull15m,
    candles1h: bull1h,
    candles4h: sideways4h,
    nowMs,
  });
  assert.equal(res4h.decision, 'ALLOW_LONG');
  assert.equal(res4h.tf4h.assessment.regime, 'SIDEWAYS_RANGE');
  assert.equal(res4h.tf4h.isOptionalContext, true);
});

// ---------------------------------------------------------------------------
// Config, Pipeline, Verifier & Performance Analytics Integration Tests
// ---------------------------------------------------------------------------

test('Hierarchical Regime Config Validation: defaults to BALANCED and accepts STRICT / BALANCED / ADAPTIVE', () => {
  assert.equal(DEFAULT_AUTO_SIGNAL_CONFIG.strategy.regimePolicy, 'BALANCED');

  const strictCfg = validateAutoSignalConfig({
    strategy: { regimePolicy: 'STRICT' },
  } as Partial<AutoSignalConfig>);
  assert.equal(strictCfg.valid, true);
  assert.equal(strictCfg.config.strategy.regimePolicy, 'STRICT');

  const invalidCfg = validateAutoSignalConfig({
    strategy: { regimePolicy: 'YOLO_MODE' as AutoSignalConfig['strategy']['regimePolicy'] },
  } as Partial<AutoSignalConfig>);
  assert.equal(invalidCfg.valid, false);
});

test('Hierarchical Regime Pipeline & Verifier Integration: enforces 15M/1H/4H policy and preserves safety locks', () => {
  const nowMs = Date.UTC(2026, 7, 2, 12, 0, 0);
  const lowerUp = buildSyntheticTrendCandles({ count: 90, timeframe: '5m', direction: 'UP', nowMs });
  const primaryUp = buildSyntheticTrendCandles({ count: 110, timeframe: '15m', direction: 'UP', nowMs });
  const higherUp = buildSyntheticTrendCandles({ count: 90, timeframe: '1h', direction: 'UP', nowMs });
  const candles4hUp = buildSyntheticTrendCandles({ count: 110, timeframe: '4h', direction: 'UP', nowMs });
  const candles4hBear = buildCandles(160, nowMs, 'BEAR_TREND', '4h');
  const mid = primaryUp[primaryUp.length - 1].close;

  // Explicit test-only RSI override so synthetic trend fixture focuses on 15M/1H/4H regime policy gating
  const testCfg = structuredClone(DEFAULT_AUTO_SIGNAL_CONFIG);
  testCfg.strategy.rsiLongMaxExclusive = 75;
  testCfg.strategy.rsiShortMinExclusive = 25;

  // 1. Aligned -> passes all pipeline stages + 13 verifier checks + Extended Check C2
  const alignedRes = evaluateCandidatePipelineFromSnapshot({
    candidate: makeCandidateDescriptor('SOL', nowMs),
    timeframe: '15m',
    analysisExchange: 'okx',
    analysisSymbol: 'SOL-USDT-SWAP',
    lowerCandles: lowerUp,
    primaryCandles: primaryUp,
    higherCandles: higherUp,
    candles4h: candles4hUp,
    venueSnapshots: [makeVenueSnapshot('okx', 'SOL', mid, nowMs)],
    config: testCfg,
    regimePolicy: 'BALANCED',
    nowMs,
  });
  assert.equal(alignedRes.overallOutcome, 'QUALIFIED_RESEARCH_CANDIDATE');
  assert.equal(alignedRes.hierarchicalRegime?.decision, 'ALLOW_LONG');
  assert.equal(alignedRes.hierarchicalRegime?.policyMode, 'BALANCED');
  assert.equal(alignedRes.verifierStatus, 'PASS');
  assert.equal(alignedRes.signal_approved, false);
  assert.equal(alignedRes.execution_enabled, false);
  const c2Aligned = alignedRes.verification.extendedChecks?.find((c) => c.id === 'hierarchical_mtf_regime');
  assert.equal(c2Aligned?.status, 'PASS');

  // 2. 4H opposing -> OPTIONAL context in default mode (does NOT block valid 1H + 15M candidate)
  const optional4hRes = evaluateCandidatePipelineFromSnapshot({
    candidate: makeCandidateDescriptor('SOL', nowMs),
    timeframe: '15m',
    analysisExchange: 'okx',
    analysisSymbol: 'SOL-USDT-SWAP',
    lowerCandles: lowerUp,
    primaryCandles: primaryUp,
    higherCandles: higherUp,
    candles4h: candles4hBear,
    venueSnapshots: [makeVenueSnapshot('okx', 'SOL', mid, nowMs)],
    config: testCfg,
    regimePolicy: 'BALANCED',
    nowMs,
  });
  assert.equal(optional4hRes.overallOutcome, 'QUALIFIED_RESEARCH_CANDIDATE');
  assert.equal(optional4hRes.hierarchicalRegime?.decision, 'ALLOW_LONG');
  assert.equal(optional4hRes.trendArchitecture?.optionalContextStatus, 'OPPOSING');
  assert.equal(optional4hRes.signal_approved, false);
  assert.equal(optional4hRes.execution_enabled, false);

  // 2b. LEGACY_MANDATORY_4H opt-in still blocks opposing 4H for controlled historical comparison
  const blocked4hLegacy = evaluateCandidatePipelineFromSnapshot({
    candidate: makeCandidateDescriptor('SOL', nowMs),
    timeframe: '15m',
    analysisExchange: 'okx',
    analysisSymbol: 'SOL-USDT-SWAP',
    lowerCandles: lowerUp,
    primaryCandles: primaryUp,
    higherCandles: higherUp,
    candles4h: candles4hBear,
    venueSnapshots: [makeVenueSnapshot('okx', 'SOL', mid, nowMs)],
    config: testCfg,
    regimePolicy: 'BALANCED',
    trendPolicy: 'LEGACY_MANDATORY_4H',
    nowMs,
  });
  assert.equal(blocked4hLegacy.overallOutcome, 'REJECTED');
  assert.equal(blocked4hLegacy.hierarchicalRegime?.decision, 'BLOCKED');
  assert.equal(blocked4hLegacy.signal_approved, false);
  assert.equal(blocked4hLegacy.execution_enabled, false);
  assert.ok(blocked4hLegacy.rejectionReasons.some((r) => r.includes('4H opposite directional trend')));

  // 3. Direct Verifier Check C2 independently catches opposing 4H candles even if someone passed a permissive assessment
  const dq = validateMarketDataQuality(primaryUp, {
    timeframe: '15m',
    minClosedCandles: 60,
    nowMs,
  });
  const tech = runTechnicalAnalysis(dq.validClosedCandles);
  const struct = analyzeMarketStructure(dq.validClosedCandles);
  const mtf = evaluateMtfConfirmation({
    primaryTimeframe: '15m',
    candidateDirection: 'LONG',
    lowerCandles: lowerUp,
    primaryCandles: primaryUp,
    higherCandles: higherUp,
    nowMs,
  });
  const venue = makeVenueSnapshot('okx', 'SOL', mid, nowMs);
  const liq = evaluateLiquidityAndSlippage(venue.orderBook, 'LONG', undefined, nowMs);
  const fund = evaluateFundingConfirmation(venue.funding, 'LONG', undefined, nowMs);
  const setup = buildResearchSetup({ technical: tech, structure: struct, riskRewardReference: 3 });
  const conf = evaluateConfluence(tech, struct, 'LONG');
  const staleCheckResult = runIndependentResearchVerification(
    {
      exchange: 'okx',
      exchangeSymbol: 'SOL-USDT-SWAP',
      timeframe: '15m',
      closedCandles: dq.validClosedCandles,
      dataQuality: dq.report,
      technical: tech,
      mtf,
      liquidity: liq,
      funding: fund,
      setup,
      confluence: conf,
      minRiskReward: 3,
      rawPrimaryCandles: primaryUp,
      rawOrderBook: venue.orderBook,
      rawFunding: venue.funding,
      regimePolicy: 'BALANCED',
      rawRegimeCandles: {
        candles15m: primaryUp,
        candles1h: higherUp,
        candles4h: candles4hBear,
      },
    },
    nowMs
  );
  const c2Optional = staleCheckResult.extendedChecks?.find((c) => c.id === 'hierarchical_mtf_regime');
  assert.equal(c2Optional?.status, 'PASS');
  assert.equal(staleCheckResult.signal_approved, false);
  assert.equal(staleCheckResult.execution_enabled, false);
});

test('Hierarchical Regime Performance Reporting: groups outcomes by regime, policyMode, and htfAlignment', () => {
  const now = Date.UTC(2026, 7, 3, 12, 0, 0);

  const makeSig = (
    id: string,
    regime15m: 'STRONG_BULLISH_TREND' | 'STRONG_BEARISH_TREND',
    policy: 'BALANCED' | 'ADAPTIVE',
    htfAlignment: 'ALIGNED_BULLISH' | 'NEUTRAL_4H',
    outcome: 'TARGET_3' | 'STOP_LOSS'
  ): PublishedResearchSignal => ({
    signalId: id,
    pipelineRunId: 'PIPE-REGIME-PERF',
    verificationId: `VER-${id}`,
    configVersion: 1,
    configHash: 'cfg123',
    canonicalAssetId: 'BTC',
    assetName: 'Bitcoin',
    profiles: ['MAJOR_COINS'],
    preferredExchange: 'okx',
    preferredSymbol: 'BTC-USDT-SWAP',
    timeframe: '15m',
    direction: 'LONG',
    state: outcome === 'TARGET_3' ? 'TARGET_3_OBSERVED' : 'STOP_LOSS_OBSERVED',
    publishedAt: new Date(now - 3600_000).toISOString(),
    expiresAt: new Date(now + 3600_000).toISOString(),
    cooldownUntil: new Date(now + 1800_000).toISOString(),
    updatedAt: new Date(now).toISOString(),
    entryObservedAt: new Date(now - 3000_000).toISOString(),
    entryObservedPrice: 50000,
    referenceEntry: 50000,
    entryZoneLow: 49900,
    entryZoneHigh: 50100,
    entryTrigger: 'Closed 15m breakout-retest',
    invalidationPrice: 49400,
    stopLossReference: 49500,
    stopDistancePct: 1,
    targets: [
      { level: 'T1', label: 'T1', price: 50500, rrMultiple: 1, distancePct: 1, basis: 'RISK_MULTIPLE_PROJECTION', structuralRef: null, verified: true },
      { level: 'T2', label: 'T2', price: 51000, rrMultiple: 2, distancePct: 2, basis: 'RISK_MULTIPLE_PROJECTION', structuralRef: null, verified: true },
      { level: 'T3', label: 'T3', price: 51500, rrMultiple: 3, distancePct: 3, basis: 'RISK_MULTIPLE_PROJECTION', structuralRef: null, verified: true },
    ],
    primaryTargetPrice: 50500,
    riskRewardRatio: 3,
    spreadBps: 1.5,
    estimatedSlippageBps: 2,
    adverseFundingCostBps: 0.5,
    mtfStatus: 'ALIGNED',
    confluenceAligned: 5,
    retestObserved: true,
    rationale: ['Synthetic performance test record'],
    invalidationConditions: ['Below stop reference'],
    stateHistory: [],
    targetsObserved: outcome === 'TARGET_3' ? ['T1', 'T2', 'T3'] : [],
    resolvedOutcome: outcome,
    researchMeta: {
      hierarchicalRegimePolicy: policy,
      hierarchicalRegimeDecision: 'ALLOW_LONG',
      regime15m,
      regime1h: 'STRONG_BULLISH_TREND',
      regime4h: htfAlignment === 'NEUTRAL_4H' ? 'TRANSITION_UNCERTAIN' : 'STRONG_BULLISH_TREND',
      htfAlignment,
      strictConfirmationRequired: htfAlignment === 'NEUTRAL_4H',
    },
    disclaimer: 'Research-only record.',
    signal_approved: false,
    execution_enabled: false,
  });

  const perf = computeAutomatedSignalPerformance(
    [
      makeSig('SIG-1', 'STRONG_BULLISH_TREND', 'BALANCED', 'ALIGNED_BULLISH', 'TARGET_3'),
      makeSig('SIG-2', 'STRONG_BULLISH_TREND', 'ADAPTIVE', 'NEUTRAL_4H', 'STOP_LOSS'),
    ],
    undefined,
    now
  );

  assert.ok(perf.byHierarchicalRegime?.some((r) => r.key === 'ALLOW_LONG' && r.totalPublished === 2));
  assert.ok(perf.byRegimePolicy?.some((r) => r.key === 'BALANCED' && r.t1ObservedCount === 1));
  assert.ok(perf.byRegimePolicy?.some((r) => r.key === 'ADAPTIVE' && r.pureStopLossCount === 1));
  assert.ok(perf.byHigherTimeframeAlignment?.some((r) => r.key === 'ALIGNED_BULLISH'));
  assert.ok(perf.byHigherTimeframeAlignment?.some((r) => r.key === 'NEUTRAL_4H'));
  assert.equal(perf.signal_approved, false);
  assert.equal(perf.execution_enabled, false);
});

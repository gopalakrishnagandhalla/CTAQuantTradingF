import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  LiquidityIntelligenceResult,
  MarketRegimeAssessment,
  MarketSnapshot,
  MarketStructureResult,
  OhlcvCandle,
  TechnicalAnalysisResult,
} from '../src/types/market.ts';
import { evaluateTrendContinuationStrategy } from '../server/engines/strategies/trendContinuation.ts';
import { evaluateBreakoutRetestStrategy } from '../server/engines/strategies/breakoutRetest.ts';
import { evaluatePullbackStrategy } from '../server/engines/strategies/pullback.ts';
import { evaluateLiquiditySweepReversalStrategy } from '../server/engines/strategies/liquiditySweepReversal.ts';
import { evaluateMeanReversionStrategy } from '../server/engines/strategies/meanReversion.ts';
import { coordinateStrategies } from '../server/engines/strategies/strategyCoordinator.ts';
import { evaluateMarketSnapshot } from '../server/engines/unifiedEvaluator.ts';
import { computePositionSizing } from '../server/engines/riskGeometryEngine.ts';
import { runHistoricalBacktest } from '../server/engines/backtest.ts';
import {
  appendFundingObservations,
  appendOrderBookSnapshot,
  appendRetrievalQualityRecord,
  appendSpreadObservations,
  listAllHistoricalArchivesSummary,
  loadContractMetadataVersions,
  loadFundingObservations,
  loadOrderBookSnapshots,
  saveContractMetadataVersion,
  saveHistoricalCandles,
  setHistoricalDataDirForTests,
} from '../server/storage/historicalStore.ts';
import {
  buildScannerConfigMigrationPreview,
  DEFAULT_AUTO_SIGNAL_CONFIG,
} from '../server/storage/signalConfigStore.ts';

function makeClosedCandles(
  count: number,
  opts?: {
    startMs?: number;
    stepMs?: number;
    startPrice?: number;
    drift?: number;
    lastCandle?: Partial<OhlcvCandle>;
    prevCandle?: Partial<OhlcvCandle>;
  }
): OhlcvCandle[] {
  const startMs = opts?.startMs ?? Date.UTC(2026, 10, 1, 0, 0, 0);
  const stepMs = opts?.stepMs ?? 3600_000;
  let price = opts?.startPrice ?? 100;
  const drift = opts?.drift ?? 0.25;
  const out: OhlcvCandle[] = [];
  for (let i = 0; i < count; i += 1) {
    const open = price;
    const close = Math.max(1, open + drift + Math.sin(i * 0.4) * 0.2);
    const high = Math.max(open, close) + 0.6;
    const low = Math.min(open, close) - 0.6;
    const openTime = startMs + i * stepMs;
    out.push({
      openTime,
      open,
      high,
      low,
      close,
      volume: 1000,
      quoteVolume: 1000 * close,
      closeTime: openTime + stepMs - 1,
      isClosed: true,
    });
    price = close;
  }
  if (opts?.prevCandle && out.length >= 2) {
    out[out.length - 2] = { ...out[out.length - 2], ...opts.prevCandle };
  }
  if (opts?.lastCandle && out.length >= 1) {
    out[out.length - 1] = { ...out[out.length - 1], ...opts.lastCandle };
  }
  return out;
}

function makeTech(overrides?: Partial<TechnicalAnalysisResult>): TechnicalAnalysisResult {
  return {
    latestClose: 120,
    candleCount: 120,
    trend: {
      ema20: 118,
      ema50: 112,
      ema200: 100,
      ema20SlopePct: 0.4,
      ema50SlopePct: 0.25,
      directionalBias: 'BULLISH',
      rationale: 'Synthetic bullish EMA stack',
    },
    momentum: {
      rsi14: 64,
      macd: 1.5,
      macdSignal: 1.0,
      macdHistogram: 0.5,
      adx14: 28,
      plusDi14: 30,
      minusDi14: 14,
    },
    volatility: {
      atr14: 2.0,
      atrPct: 1.67,
      bbUpper: 124,
      bbMiddle: 116,
      bbLower: 108,
      bbWidthPct: 13.8,
    },
    volume: {
      latestVolume: 1800,
      sma20Volume: 1000,
      relativeVolume: 1.8,
    },
    ...overrides,
  } as unknown as TechnicalAnalysisResult;
}

function withRsiHistory(
  extreme: number,
  previous: number,
  overrides: Partial<TechnicalAnalysisResult>
): TechnicalAnalysisResult {
  const tech = makeTech(overrides);
  const path = [...Array(8).fill(extreme), ...Array(8).fill(previous), tech.momentum.rsi14];
  tech.series = path.map((rsi14) => ({ rsi14 })) as TechnicalAnalysisResult['series'];
  return tech;
}

function makeStructure(overrides?: Partial<MarketStructureResult>): MarketStructureResult {
  return {
    structureBias: 'BULLISH',
    recentSwingHigh: { price: 117, index: 90, time: Date.UTC(2026, 10, 4, 0, 0, 0), type: 'HIGH' },
    recentSwingLow: { price: 114, index: 80, time: Date.UTC(2026, 10, 3, 12, 0, 0), type: 'LOW' },
    events: [{ type: 'BOS', direction: 'BULLISH', price: 117, index: 98, time: Date.UTC(2026, 10, 4, 8, 0, 0), description: 'Bullish BOS' }],
    ...overrides,
  } as unknown as MarketStructureResult;
}

function makeRegime(regime: MarketRegimeAssessment['regime']): MarketRegimeAssessment {
  return {
    regime,
    directionalSuitable: regime === 'STRONG_BULLISH_TREND' || regime === 'STRONG_BEARISH_TREND',
    allowedDirections:
      regime === 'STRONG_BULLISH_TREND'
        ? ['LONG']
        : regime === 'STRONG_BEARISH_TREND'
          ? ['SHORT']
          : [],
    confidence: 'HIGH',
    confidenceScore: 80,
    blocksDirectionalSignals: !(regime === 'STRONG_BULLISH_TREND' || regime === 'STRONG_BEARISH_TREND'),
    adx14: 28,
    atrPct: 1.5,
    bbWidthPct: 8.0,
    supportingEvidence: [],
    dataFreshness: 'FRESH',
    reason: `Synthetic ${regime}`,
    evaluatedAt: new Date(Date.UTC(2026, 10, 5, 0, 0, 0)).toISOString(),
  } as unknown as MarketRegimeAssessment;
}

test('Phase 3B Strategy Independence: Breakout is NOT blocked by pullback RSI threshold', () => {
  const candles = makeClosedCandles(100, {
    prevCandle: { open: 116, high: 119, low: 115.5, close: 118.5, volume: 1500 },
    lastCandle: { open: 118.2, high: 120.5, low: 117.2, close: 120.0, volume: 1800 },
  });
  const tech = makeTech({
    momentum: { rsi14: 68, macd: 1.2, macdSignal: 0.7, macdHistogram: 0.5, adx14: 26, plusDi14: 28, minusDi14: 12 },
  });
  const res = evaluateBreakoutRetestStrategy({
    closedCandles: candles,
    technical: tech,
    structure: makeStructure(),
    marketRegime: makeRegime('STRONG_BULLISH_TREND'),
    minRiskReward: 2,
  });
  assert.equal(res.triggered, true);
  assert.equal(res.direction, 'LONG');
  assert.equal(res.rsiPolicy?.mode, 'NOT_REQUIRED');
  assert.equal(res.signal_approved, false);
  assert.equal(res.execution_enabled, false);
});

test('Phase 3B Strategy Independence: Trend Continuation works with momentum RSI (64) and no fresh BOS on bar', () => {
  const candles = makeClosedCandles(100, {
    drift: 0.3,
    lastCandle: { open: 118.5, high: 120.5, low: 118.0, close: 120.0, volume: 1400 },
  });
  const tech = makeTech({
    trend: { ema20: 118, ema50: 112, ema200: 100, ema20SlopePct: 0.4, ema50SlopePct: 0.25, directionalBias: 'BULLISH', rationale: 'test' },
    momentum: { rsi14: 64, macd: 1.2, macdSignal: 0.8, macdHistogram: 0.4, adx14: 26, plusDi14: 28, minusDi14: 12 },
  });
  const res = evaluateTrendContinuationStrategy({
    closedCandles: candles,
    technical: tech,
    structure: makeStructure({ events: [] }), // No brand-new BOS required when trend is established
    marketRegime: makeRegime('STRONG_BULLISH_TREND'),
    requireEmaSlope: false,
    minRiskReward: 2,
  });
  assert.equal(res.triggered, true);
  assert.equal(res.direction, 'LONG');
  assert.equal(res.rsiPolicy?.mode, 'NOT_REQUIRED');
});

test('Phase 3B Pullback Strategy owns RSI pullback thresholds (rejects LONG without a prior dip, passes dip-and-recovery)', () => {
  const candles = makeClosedCandles(100, {
    lastCandle: { open: 116.5, high: 118.5, low: 116.0, close: 117.5, volume: 1200 },
  });
  const failRes = evaluatePullbackStrategy({
    closedCandles: candles,
    technical: withRsiHistory(60, 62, { momentum: { rsi14: 64, macd: 0.4, macdSignal: 0.3, macdHistogram: 0.1, adx14: 25, plusDi14: 24, minusDi14: 14 } }),
    structure: makeStructure(),
    marketRegime: makeRegime('STRONG_BULLISH_TREND'),
  });
  assert.equal(failRes.triggered, false);
  assert.ok((failRes.failedConditions ?? []).some((r) => r.includes('RSI 14')));

  const passRes = evaluatePullbackStrategy({
    closedCandles: candles,
    technical: withRsiHistory(39, 50, { momentum: { rsi14: 54, macd: 0.4, macdSignal: 0.3, macdHistogram: 0.1, adx14: 25, plusDi14: 24, minusDi14: 14 } }),
    structure: makeStructure(),
    marketRegime: makeRegime('STRONG_BULLISH_TREND'),
  });
  assert.equal(passRes.triggered, true);
  assert.equal(passRes.direction, 'LONG');
  assert.equal(passRes.rsiPolicy?.mode, 'PULLBACK_COUNTERTREND');
});

test('Phase 3B Mean Reversion stays strictly disabled in directional trends', () => {
  const candles = makeClosedCandles(100, {
    lastCandle: { open: 109, high: 111, low: 107.5, close: 110, volume: 1000 },
  });
  const trendBlocked = evaluateMeanReversionStrategy({
    closedCandles: candles,
    technical: makeTech({ momentum: { rsi14: 28, macd: null, macdSignal: null, macdHistogram: null, adx14: 32, plusDi14: 30, minusDi14: 10 } }),
    marketRegime: makeRegime('STRONG_BULLISH_TREND'),
  });
  assert.equal(trendBlocked.triggered, false);
  assert.equal(trendBlocked.regimeSuitable, false);
});

test('Phase 3B Liquidity Sweep alone never triggers without reclaim & CHOCH/BOS', () => {
  const candles = makeClosedCandles(60, {
    lastCandle: { open: 101, high: 102, low: 98, close: 99, volume: 1500 },
  });
  const liq = {
    sweeps: [{ side: 'SELL_SIDE', sweptLevel: 100, wickExtreme: 98, reclaimed: false, barIndex: 59 }],
  } as unknown as LiquidityIntelligenceResult;
  const res = evaluateLiquiditySweepReversalStrategy({
    closedCandles: candles,
    technical: makeTech(),
    structure: makeStructure({ events: [] }),
    marketRegime: makeRegime('SIDEWAYS_RANGE'),
    liquidityIntelligence: liq,
  });
  assert.equal(res.triggered, false);
  assert.ok((res.failedConditions ?? []).length >= 1);
});

test('Phase 3B StrategyCoordinator: duplicate suppression & deterministic arbitration', () => {
  const candles = makeClosedCandles(100, {
    prevCandle: { open: 116, high: 119, low: 115.5, close: 118.5, volume: 1500 },
    lastCandle: { open: 118.2, high: 120.5, low: 117.2, close: 120.0, volume: 1800 },
  });
  const tech = makeTech({
    trend: { ema20: 118, ema50: 112, ema200: 100, ema20SlopePct: 0.4, ema50SlopePct: 0.25, directionalBias: 'BULLISH', rationale: 'test' },
    momentum: { rsi14: 64, macd: 1.5, macdSignal: 1.0, macdHistogram: 0.5, adx14: 26, plusDi14: 28, minusDi14: 12 },
  });
  // Phase 4 default: multiple same-direction strategies without sufficient OOS evidence fail closed
  const failClosed = coordinateStrategies({
    assetId: 'BTC',
    timeframe: '1h',
    closedCandles: candles,
    technical: tech,
    structure: makeStructure(),
    marketRegime: makeRegime('STRONG_BULLISH_TREND'),
    requireEmaSlope: false,
  });
  assert.equal(failClosed.status, 'UNCONFIRMED');
  assert.equal(failClosed.selectionBasis, 'AMBIGUOUS_MULTI_STRATEGY_NO_OOS');
  assert.equal(failClosed.selectedStrategyId, null);
  assert.ok(failClosed.alternativeEligibleStrategies.includes('BREAKOUT_RETEST'));
  assert.ok(failClosed.alternativeEligibleStrategies.includes('TREND_CONTINUATION'));
  assert.equal(failClosed.signal_approved, false);
  assert.equal(failClosed.execution_enabled, false);

  // Explicit opt-in legacy priority policy remains available when requested explicitly
  const first = coordinateStrategies({
    assetId: 'BTC',
    timeframe: '1h',
    closedCandles: candles,
    technical: tech,
    structure: makeStructure(),
    marketRegime: makeRegime('STRONG_BULLISH_TREND'),
    requireEmaSlope: false,
    selectionPolicy: 'DOCUMENTED_PRIORITY',
  });
  assert.equal(first.status, 'SELECTED');
  assert.equal(first.selectedStrategyId, 'BREAKOUT_RETEST');
  assert.ok(first.alternativeEligibleStrategies.includes('TREND_CONTINUATION'));
  assert.equal(first.signal_approved, false);
  assert.equal(first.execution_enabled, false);

  const dup = coordinateStrategies({
    assetId: 'BTC',
    timeframe: '1h',
    closedCandles: candles,
    technical: tech,
    structure: makeStructure(),
    marketRegime: makeRegime('STRONG_BULLISH_TREND'),
    requireEmaSlope: false,
    selectionPolicy: 'DOCUMENTED_PRIORITY',
    recentEventKeys: new Set([first.eventDedupeKey as string]),
  });
  assert.equal(dup.duplicateSuppressed, true);
  assert.equal(dup.selectedStrategyId, null);
});

test('Phase 3B Shared MarketSnapshot Parity: identical frozen snapshot yields identical deterministic decision', () => {
  const candles = makeClosedCandles(220, { startPrice: 100, drift: 0.15 });
  const nowMs = candles[candles.length - 1].closeTime + 1000;
  const snap: MarketSnapshot = {
    exchange: 'binance',
    exchangeSymbol: 'BTCUSDT',
    canonicalAssetId: 'BTC',
    timeframe: '1h',
    closedCandles: candles,
    nowMs,
    dataSource: 'FROZEN_SNAPSHOT',
  };
  const a = evaluateMarketSnapshot(snap, { feeBpsPerSide: 5, spreadBpsOverride: 2, slippageBpsOverride: 1 });
  const b = evaluateMarketSnapshot(snap, { feeBpsPerSide: 5, spreadBpsOverride: 2, slippageBpsOverride: 1 });
  assert.equal(a.strategyCoordination.status, b.strategyCoordination.status);
  assert.equal(a.strategyCoordination.selectedStrategyId, b.strategyCoordination.selectedStrategyId);
  assert.equal(a.marketRegime?.regime, b.marketRegime?.regime);
  assert.equal(a.dataCompleteness, 'PARTIAL_OHLCV_ONLY');
  assert.ok(a.missingFields.includes('funding'));
  assert.ok(a.missingFields.includes('orderBook'));
  assert.ok(a.missingFields.includes('higherCandles'));
  assert.equal(a.signal_approved, false);
  assert.equal(a.execution_enabled, false);
});

test('Phase 3B Cost-Aware Sizing: explicit OKX contractQty vs baseUnitQty units & never exceeds risk budget', () => {
  // OKX-style contract: 1 contract = 0.01 BTC
  const okx = computePositionSizing({
    entryPrice: 90000,
    stopLossPrice: 87300, // 3% stop
    direction: 'LONG',
    accountCapitalUsdt: 10000,
    riskPerTradePct: 1,
    feeBpsPerSide: 5,
    spreadBps: 2,
    slippageBps: 1,
    contract: { contractMultiplier: 0.01, quantityStep: 1 },
  });
  assert.equal(okx.sizingStatus, 'PASS');
  assert.equal(okx.quantityUnitLabel, 'CONTRACTS');
  assert.equal(okx.contractQty, okx.recommendedBaseQty);
  assert.ok(Math.abs((okx.baseUnitQty ?? 0) - (okx.contractQty ?? 0) * 0.01) < 1e-8);
  assert.ok((okx.totalEstimatedStopRiskUsdt ?? 0) <= 100.0001);
  assert.ok(Math.abs((okx.quoteNotionalUsdt ?? 0) - (okx.baseUnitQty ?? 0) * 90000) < 0.05);

  // Backtest with cost-aware sizing enabled enforces trade metadata & funnel
  const candles = makeClosedCandles(240, { startPrice: 100, drift: 0.12 });
  const bt = runHistoricalBacktest(candles, {
    exchange: 'binance',
    exchangeSymbol: 'BTCUSDT',
    timeframe: '1h',
    evaluationMode: 'COORDINATED_STRATEGIES',
    useCostAwareSizing: true,
    initialCapitalUsdt: 10000,
    riskPerTradePct: 1,
    riskRewardRatio: 2,
    feeBpsPerSide: 5,
    spreadBps: 2,
    slippageBps: 1,
    fundingBpsPer8h: 1,
    mode: 'IN_SAMPLE',
    inSampleRatio: 0.7,
  });
  assert.equal(bt.status, 'COMPLETED');
  assert.equal(bt.evaluationMode, 'COORDINATED_STRATEGIES');
  assert.ok(bt.strategyFunnel);
  assert.ok(bt.strategyFunnel!.overall.candidatesEvaluated > 0);
  assert.ok(bt.strategyFunnel!.byStrategy.TREND_CONTINUATION);
  assert.ok(bt.strategyFunnel!.byStrategy.BREAKOUT_RETEST);
  assert.ok(bt.strategyFunnel!.byStrategy.PULLBACK);
  assert.ok(bt.strategyFunnel!.byStrategy.LIQUIDITY_SWEEP_REVERSAL);
  assert.ok(bt.strategyFunnel!.byStrategy.MEAN_REVERSION);
  assert.equal(bt.lookAheadChecksPassed, true);
});

test('Phase 3B Historical Multi-Archive Store: deduplication, retention, metadata versions & quality logs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cta-hist-3b-'));
  try {
    setHistoricalDataDirForTests(tmpDir);
    const candles = makeClosedCandles(10);
    const s1 = saveHistoricalCandles({
      exchange: 'binance',
      exchangeSymbol: 'BTCUSDT',
      timeframe: '1h',
      incomingCandles: candles,
      source: 'TEST',
    });
    assert.equal(s1.addedCount, 10);
    // Re-saving same candles deduplicates cleanly (restart/resume idempotency)
    const s2 = saveHistoricalCandles({
      exchange: 'binance',
      exchangeSymbol: 'BTCUSDT',
      timeframe: '1h',
      incomingCandles: candles,
      source: 'TEST',
    });
    assert.equal(s2.addedCount, 0);

    const v1 = saveContractMetadataVersion({
      exchange: 'okx',
      exchangeSymbol: 'BTC-USDT-SWAP',
      canonicalAssetId: 'BTC',
      contractMultiplier: 0.01,
      quantityStep: 1,
      minOrderQty: 1,
      maxOrderQty: 10000,
      tickSize: 0.1,
      minNotional: 10,
      status: 'TRADING',
      source: 'TEST',
    });
    const v1Dup = saveContractMetadataVersion({
      exchange: 'okx',
      exchangeSymbol: 'BTC-USDT-SWAP',
      canonicalAssetId: 'BTC',
      contractMultiplier: 0.01,
      quantityStep: 1,
      minOrderQty: 1,
      maxOrderQty: 10000,
      tickSize: 0.1,
      minNotional: 10,
      status: 'TRADING',
      source: 'TEST',
    });
    assert.equal(v1.metadataVersion, 'v1');
    assert.equal(v1Dup.metadataVersion, 'v1');
    assert.equal(loadContractMetadataVersions('okx', 'BTC-USDT-SWAP').length, 1);

    appendFundingObservations({
      exchange: 'binance',
      exchangeSymbol: 'BTCUSDT',
      canonicalAssetId: 'BTC',
      source: 'TEST',
      observations: [
        { observationTimestamp: 1000, receivedTimestamp: 2000, fundingRate: 0.0001, fundingRateBpsPer8h: 1, source: 'TEST', contractMetadataVersion: 'v1' },
        { observationTimestamp: 1000, receivedTimestamp: 2001, fundingRate: 0.0001, fundingRateBpsPer8h: 1, source: 'TEST', contractMetadataVersion: 'v1' },
      ],
    });
    assert.equal(loadFundingObservations('binance', 'BTCUSDT').length, 1);

    appendSpreadObservations({
      exchange: 'binance',
      exchangeSymbol: 'BTCUSDT',
      canonicalAssetId: 'BTC',
      source: 'TEST',
      observations: [
        { observationTimestamp: 1000, receivedTimestamp: 2000, bestBid: 100, bestAsk: 100.05, spreadBps: 5, midPrice: 100.025, source: 'TEST', contractMetadataVersion: 'v1' },
      ],
    });

    for (let k = 0; k < 5; k += 1) {
      appendOrderBookSnapshot({
        exchange: 'binance',
        exchangeSymbol: 'BTCUSDT',
        canonicalAssetId: 'BTC',
        maxSnapshots: 3,
        snapshot: {
          observationTimestamp: 1000 + k * 1000,
          receivedTimestamp: 1500 + k * 1000,
          bids: [[100, 1]],
          asks: [[100.1, 1]],
          bestBid: 100,
          bestAsk: 100.1,
          spreadBps: 10,
          source: 'TEST',
          contractMetadataVersion: 'v1',
        },
      });
    }
    assert.equal(loadOrderBookSnapshots('binance', 'BTCUSDT').length, 3); // retention cap enforced

    appendRetrievalQualityRecord({
      exchange: 'binance',
      exchangeSymbol: 'BTCUSDT',
      canonicalAssetId: 'BTC',
      observationType: 'ORDER_BOOK',
      observationTimestamp: 1000,
      receivedTimestamp: 2000,
      source: 'TEST',
      status: 'UNSUPPORTED_BACKFILL',
      recordsAdded: 0,
      gapsDetected: 0,
      error: null,
      contractMetadataVersion: 'v1',
    });

    const summary = listAllHistoricalArchivesSummary();
    assert.equal(summary.ohlcvDatasets, 1);
    assert.equal(summary.fundingFiles, 1);
    assert.equal(summary.spreadFiles, 1);
    assert.equal(summary.orderBookFiles, 1);
    assert.equal(summary.metadataFiles, 1);
    assert.equal(summary.qualityFiles, 1);
  } finally {
    setHistoricalDataDirForTests(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 3B Scanner Config Migration Preview: read-only, detects BOTH/MID_CAP starvation & quota > max', () => {
  const savedConfig = structuredClone(DEFAULT_AUTO_SIGNAL_CONFIG);
  savedConfig.scanning.profile = 'BOTH';
  savedConfig.scanning.maxAssetsPerScan = 12;
  savedConfig.scanning.profileQuotas = { major: 5, midCap: 7, microCap: 6 };

  const preview = buildScannerConfigMigrationPreview(savedConfig);
  assert.equal(preview.applied, false);
  assert.equal(preview.requiresUserConfirmation, true);
  assert.equal(preview.migrationRecommended, true);
  assert.equal(preview.current.activatedProfiles.activatesMidCap, false);
  assert.equal(preview.proposed.profile, 'ALL');
  assert.equal(preview.proposed.maxAssetsPerScan, 18);
  assert.equal(preview.proposed.activatedProfiles.activatesMidCap, true);
  // Original input object MUST remain completely unmutated
  assert.equal(savedConfig.scanning.profile, 'BOTH');
  assert.equal(savedConfig.scanning.maxAssetsPerScan, 12);
});

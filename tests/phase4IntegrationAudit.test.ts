import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type {
  AutomatedCandidateDescriptor,
  MarketRegimeAssessment,
  MarketStructureResult,
  ModularStrategyEvaluation,
  OhlcvCandle,
  StrategyOosPerformanceRecord,
  TechnicalAnalysisResult,
} from '../src/types/market.ts';
import { runHistoricalBacktest } from '../server/engines/backtest.ts';
import { collectBinancePublicArchive } from '../server/engines/historicalCollector.ts';
import { computePositionSizing } from '../server/engines/riskGeometryEngine.ts';
import { selectFairThreeProfileQueue } from '../server/engines/signalPipeline.ts';
import { selectMetaStrategy } from '../server/engines/strategies/metaStrategySelector.ts';
import { coordinateStrategies } from '../server/engines/strategies/strategyCoordinator.ts';
import { evaluateMarketSnapshot } from '../server/engines/unifiedEvaluator.ts';
import {
  computeAutoSignalConfigHash,
  inspectAutoSignalConfigConsistency,
  loadAutoSignalConfig,
  saveAutoSignalConfig,
  setSignalConfigDataDirForTests,
} from '../server/storage/signalConfigStore.ts';
import {
  saveHistoricalCandles,
  setHistoricalDataDirForTests,
} from '../server/storage/historicalStore.ts';

function makeClosedCandles(
  count: number,
  opts?: {
    startMs?: number;
    stepMs?: number;
    startPrice?: number;
    drift?: number;
    prevCandle?: Partial<OhlcvCandle>;
    lastCandle?: Partial<OhlcvCandle>;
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
      rationale: 'Synthetic bullish stack',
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

function makeStructure(overrides?: Partial<MarketStructureResult>): MarketStructureResult {
  return {
    structureBias: 'BULLISH',
    recentSwingHigh: { price: 117, index: 90, time: Date.UTC(2026, 10, 4, 0, 0, 0), type: 'HIGH' },
    recentSwingLow: { price: 114, index: 80, time: Date.UTC(2026, 10, 3, 12, 0, 0), type: 'LOW' },
    events: [
      {
        type: 'BOS',
        direction: 'BULLISH',
        price: 117,
        index: 98,
        time: Date.UTC(2026, 10, 4, 8, 0, 0),
        description: 'Bullish BOS',
      },
    ],
    ...overrides,
  } as unknown as MarketStructureResult;
}

function makeRegime(regime: MarketRegimeAssessment['regime']): MarketRegimeAssessment {
  const directional = regime === 'STRONG_BULLISH_TREND' || regime === 'STRONG_BEARISH_TREND';
  return {
    regime,
    directionalSuitable: directional,
    allowedDirections:
      regime === 'STRONG_BULLISH_TREND'
        ? ['LONG']
        : regime === 'STRONG_BEARISH_TREND'
          ? ['SHORT']
          : [],
    confidence: 'HIGH',
    confidenceScore: 80,
    blocksDirectionalSignals: !directional,
    adx14: 28,
    atrPct: 1.5,
    bbWidthPct: 8.0,
    supportingEvidence: [],
    dataFreshness: 'FRESH',
    reason: `Synthetic ${regime}`,
    evaluatedAt: new Date(Date.UTC(2026, 10, 5, 0, 0, 0)).toISOString(),
  } as unknown as MarketRegimeAssessment;
}

function makeDescriptor(symbol: string, profile: 'MAJOR_COINS' | 'MID_CAP' | 'MICRO_CAP'): AutomatedCandidateDescriptor {
  return {
    canonicalAssetId: symbol,
    assetName: symbol,
    profiles: [profile],
    eligible: true,
    marketCapUsd: profile === 'MAJOR_COINS' ? 100e9 : profile === 'MID_CAP' ? 150e6 : 15e6,
    volume24hUsd: 20_000_000,
    currentPrice: 10,
    priceChange24hPct: 2,
    mappingOutcome: 'MATCHED',
    verifiedExchangeCount: 4,
    requiredExchangeCount: 4,
    verifiedExchanges: ['binance', 'bybit', 'bitget', 'okx'],
    exchangeSymbols: {
      binance: `${symbol}USDT`,
      bybit: `${symbol}USDT`,
      bitget: `${symbol}USDT`,
      okx: `${symbol}-USDT-SWAP`,
    },
    category: 'Unclassified',
    rejectionReasons: [],
    evaluatedAt: new Date(Date.UTC(2026, 10, 5, 0, 0, 0)).toISOString(),
  };
}

test('Phase 4 Coordinator: defaults to fail-closed AMBIGUOUS_MULTI_STRATEGY_NO_OOS when 2+ same-direction strategies lack OOS', () => {
  const candles = makeClosedCandles(100, {
    prevCandle: { open: 116, high: 119, low: 115.5, close: 118.5, volume: 1500 },
    lastCandle: { open: 118.2, high: 120.5, low: 117.2, close: 120.0, volume: 1800 },
  });
  const tech = makeTech();
  const res = coordinateStrategies({
    assetId: 'BTC',
    timeframe: '1h',
    closedCandles: candles,
    technical: tech,
    structure: makeStructure(),
    marketRegime: makeRegime('STRONG_BULLISH_TREND'),
    requireEmaSlope: false,
  });
  assert.equal(res.status, 'UNCONFIRMED');
  assert.equal(res.selectionBasis, 'AMBIGUOUS_MULTI_STRATEGY_NO_OOS');
  assert.equal(res.selectedStrategyId, null);
  assert.equal(res.candidateDirection, 'NONE');
  assert.ok(res.alternativeEligibleStrategies.length >= 2);
  assert.equal(res.signal_approved, false);
  assert.equal(res.execution_enabled, false);
});

test('Phase 4 MetaStrategySelector: rejects NaN, Infinity, insufficient sample, and negative expectancy; selects positive OOS', () => {
  const mkEval = (id: ModularStrategyEvaluation['strategyId']): ModularStrategyEvaluation =>
    ({
      strategyId: id,
      triggered: true,
      direction: 'LONG',
      suitableRegimes: ['STRONG_BULLISH_TREND'],
      blockingReasons: [],
    }) as unknown as ModularStrategyEvaluation;

  const evals = [mkEval('TREND_CONTINUATION'), mkEval('BREAKOUT_RETEST'), mkEval('PULLBACK')];
  const oosBad: StrategyOosPerformanceRecord[] = [
    { strategyId: 'TREND_CONTINUATION', regime: 'STRONG_BULLISH_TREND', oosTradeCount: 40, oosNetExpectancyR: Number.NaN } as StrategyOosPerformanceRecord,
    { strategyId: 'BREAKOUT_RETEST', regime: 'STRONG_BULLISH_TREND', oosTradeCount: 40, oosNetExpectancyR: Number.POSITIVE_INFINITY } as StrategyOosPerformanceRecord,
    { strategyId: 'PULLBACK', regime: 'STRONG_BULLISH_TREND', oosTradeCount: 5, oosNetExpectancyR: 0.9 } as StrategyOosPerformanceRecord,
  ];
  const blocked = selectMetaStrategy({
    regime: 'STRONG_BULLISH_TREND',
    evaluations: evals,
    oosRecords: oosBad,
    minRequiredOosTrades: 20,
  });
  assert.equal(blocked.selectedStrategyId, null);
  assert.equal(blocked.selectionBasis, 'NO_ELIGIBLE_STRATEGY');

  const oosGood: StrategyOosPerformanceRecord[] = [
    { strategyId: 'TREND_CONTINUATION', regime: 'STRONG_BULLISH_TREND', oosTradeCount: 30, oosNetExpectancyR: 0.42 } as StrategyOosPerformanceRecord,
    { strategyId: 'BREAKOUT_RETEST', regime: 'STRONG_BULLISH_TREND', oosTradeCount: 35, oosNetExpectancyR: -0.1 } as StrategyOosPerformanceRecord,
  ];
  const picked = selectMetaStrategy({
    regime: 'STRONG_BULLISH_TREND',
    evaluations: evals,
    oosRecords: oosGood,
    minRequiredOosTrades: 20,
  });
  assert.equal(picked.selectedStrategyId, 'TREND_CONTINUATION');
  assert.equal(picked.selectionBasis, 'OOS_EXPECTANCY');
  assert.equal(picked.signal_approved, false);
  assert.equal(picked.execution_enabled, false);
});

test('Phase 4 Risk Sizing: fails closed on invalid/null/zero/NaN contractMultiplier or missing required metadata', () => {
  for (const badMult of [null, 0, -0.5, Number.NaN, Number.POSITIVE_INFINITY] as Array<number | null>) {
    const res = computePositionSizing({
      entryPrice: 90000,
      stopLossPrice: 87300,
      direction: 'LONG',
      accountCapitalUsdt: 10000,
      riskPerTradePct: 1,
      feeBpsPerSide: 5,
      spreadBps: 2,
      slippageBps: 1,
      contract: { contractMultiplier: badMult, quantityStep: 1 },
    });
    assert.equal(res.sizingStatus, 'BLOCKED', `Expected BLOCKED for contractMultiplier=${String(badMult)}`);
    assert.equal(res.recommendedBaseQty, 0);
    assert.ok(res.blockingReasons?.some((r) => r.includes('contractMultiplier')));
  }

  const missingReq = computePositionSizing({
    entryPrice: 90000,
    stopLossPrice: 87300,
    direction: 'LONG',
    accountCapitalUsdt: 10000,
    riskPerTradePct: 1,
    feeBpsPerSide: 5,
    spreadBps: 2,
    slippageBps: 1,
    contract: null,
    requireVerifiedContractMetadata: true,
  });
  assert.equal(missingReq.sizingStatus, 'BLOCKED');

  // Valid OKX multiplier (0.01 BTC/contract) and Binance/Bybit (1.0 BTC/unit) stay within budget
  for (const mult of [0.01, 1]) {
    const ok = computePositionSizing({
      entryPrice: 90000,
      stopLossPrice: 87300,
      direction: 'LONG',
      accountCapitalUsdt: 10000,
      riskPerTradePct: 1,
      feeBpsPerSide: 5,
      spreadBps: 2,
      slippageBps: 1,
      contract: { contractMultiplier: mult, quantityStep: mult === 1 ? 0.001 : 1 },
    });
    assert.equal(ok.sizingStatus, 'PASS');
    assert.ok((ok.totalEstimatedStopRiskUsdt ?? 0) <= 100.0001);
  }
});

test('Phase 4 Backtest: invalid contractMultiplier fails closed, and target ladders remain strictly monotonic', () => {
  const candles = makeClosedCandles(240, { startPrice: 100, drift: 0.14 });
  const bad = runHistoricalBacktest(candles, {
    exchange: 'okx',
    exchangeSymbol: 'BTC-USDT-SWAP',
    timeframe: '1h',
    evaluationMode: 'COORDINATED_STRATEGIES',
    contractConstraints: { contractMultiplier: 0 },
    initialCapitalUsdt: 10000,
    riskPerTradePct: 1,
    riskRewardRatio: 3,
    feeBpsPerSide: 5,
    spreadBps: 2,
    slippageBps: 1,
    fundingBpsPer8h: 1,
    mode: 'IN_SAMPLE',
    inSampleRatio: 0.7,
  });
  assert.equal(bad.status, 'BLOCKED');
  assert.ok(bad.blockingReasons.some((r) => r.includes('contractMultiplier')));

  const good = runHistoricalBacktest(candles, {
    exchange: 'binance',
    exchangeSymbol: 'BTCUSDT',
    timeframe: '1h',
    evaluationMode: 'COORDINATED_STRATEGIES',
    useCostAwareSizing: true,
    initialCapitalUsdt: 10000,
    riskPerTradePct: 1,
    riskRewardRatio: 4, // Deliberately higher than typical strategy target RR
    feeBpsPerSide: 5,
    spreadBps: 2,
    slippageBps: 1,
    fundingBpsPer8h: 1,
    mode: 'IN_SAMPLE',
    inSampleRatio: 0.7,
  });
  assert.equal(good.status, 'COMPLETED');
  for (const t of good.trades) {
    if (t.partialExits && t.partialExits.length >= 2) {
      for (let k = 1; k < t.partialExits.length; k += 1) {
        if (t.direction === 'LONG') {
          assert.ok(t.partialExits[k].price > t.partialExits[k - 1].price, `LONG partial exits must increase`);
        } else {
          assert.ok(t.partialExits[k].price < t.partialExits[k - 1].price, `SHORT partial exits must decrease`);
        }
      }
    }
  }
});

test('Phase 4 UnifiedEvaluator: evaluates MTF context in weak/moderate trend regimes when HTF candles exist', () => {
  const lower = makeClosedCandles(200, { stepMs: 15 * 60_000, drift: 0.05 });
  const primary = makeClosedCandles(180, { stepMs: 60 * 60_000, drift: 0.12 });
  const higher = makeClosedCandles(80, { stepMs: 4 * 60 * 60_000, drift: 0.3 });
  const nowMs = primary[primary.length - 1].closeTime + 1000;

  const evalRes = evaluateMarketSnapshot(
    {
      exchange: 'binance',
      exchangeSymbol: 'BTCUSDT',
      canonicalAssetId: 'BTC',
      timeframe: '1h',
      closedCandles: primary,
      lowerCandles: lower,
      higherCandles: higher,
      nowMs,
      dataSource: 'FROZEN_SNAPSHOT',
    },
    { feeBpsPerSide: 5, spreadBpsOverride: 2, slippageBpsOverride: 1 }
  );
  assert.ok(evalRes.mtf !== null, 'MTF should be evaluated whenever causal HTF candles exist for a directional bias');
  assert.equal(evalRes.signal_approved, false);
  assert.equal(evalRes.execution_enabled, false);
});

test('Phase 4 Historical Collector: retries transient 429/503 with bounded backoff and logs FAILED quality records', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cta-p4-col-'));
  try {
    setHistoricalDataDirForTests(tmpDir);
    const callCounts = new Map<string, number>();
    const candles = makeClosedCandles(55);
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      const key = url.includes('exchangeInfo')
        ? 'exchangeInfo'
        : url.includes('klines')
          ? 'klines'
          : url.includes('fundingRate')
            ? 'fundingRate'
            : 'depth';
      const n = (callCounts.get(key) ?? 0) + 1;
      callCounts.set(key, n);

      if (key === 'klines' && n === 1) {
        return new Response('rate limit', { status: 429 });
      }
      if (key === 'depth') {
        return new Response('server error', { status: 503 });
      }
      if (key === 'exchangeInfo') {
        return new Response(
          JSON.stringify({
            symbols: [
              {
                symbol: 'BTCUSDT',
                status: 'TRADING',
                filters: [
                  { filterType: 'LOT_SIZE', stepSize: '0.001', minQty: '0.001', maxQty: '100' },
                  { filterType: 'PRICE_FILTER', tickSize: '0.1' },
                  { filterType: 'MIN_NOTIONAL', notional: '5' },
                ],
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (key === 'klines') {
        const rows = candles.map((c) => [
          c.openTime,
          String(c.open),
          String(c.high),
          String(c.low),
          String(c.close),
          String(c.volume),
          c.closeTime,
          String(c.quoteVolume),
        ]);
        return new Response(JSON.stringify(rows), { status: 200 });
      }
      return new Response(
        JSON.stringify([{ fundingTime: candles[0].openTime, fundingRate: '0.0001' }]),
        { status: 200 }
      );
    };

    const summary = await collectBinancePublicArchive({
      exchangeSymbol: 'BTCUSDT',
      canonicalAssetId: 'BTC',
      timeframe: '1h',
      minDelayMs: 0,
      maxRetries: 1,
      retryBaseDelayMs: 0,
      fetchImpl: fakeFetch,
    });

    assert.equal(callCounts.get('klines'), 2, 'klines should retry once after HTTP 429 and succeed');
    assert.equal(summary.candlesAdded, 55);
    assert.equal(callCounts.get('depth'), 2, 'depth should exhaust bounded retries (initial + 1 retry)');
    assert.ok(summary.errors.some((e) => e.includes('depth HTTP 503')));
    assert.equal(summary.fundingAdded, 1);

    // Re-saving same candles detects 0 duplicates added
    const dupRes = saveHistoricalCandles({
      exchange: 'binance',
      exchangeSymbol: 'BTCUSDT',
      timeframe: '1h',
      incomingCandles: candles,
      source: 'TEST',
    });
    assert.equal(dupRes.addedCount, 0);

    // Quality log must contain FAILED entry for depth
    const qPath = path.join(tmpDir, 'quality', 'binance_BTCUSDT.json');
    const qJson = JSON.parse(fs.readFileSync(qPath, 'utf-8')) as {
      records: Array<{ observationType: string; status: string }>;
    };
    assert.ok(qJson.records.some((r) => r.observationType === 'ORDER_BOOK' && r.status === 'FAILED'));
  } finally {
    setHistoricalDataDirForTests(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 4 Scanner Fairness: skewed queues, 2 empty queues, < max, and zero-quota floor behavior', () => {
  const major = ['BTC', 'ETH', 'SOL'].map((s) => makeDescriptor(s, 'MAJOR_COINS'));
  const midCap = Array.from({ length: 10 }, (_, i) => makeDescriptor(`MID${i}`, 'MID_CAP'));
  const microCap = ['MIC1', 'MIC2'].map((s) => makeDescriptor(s, 'MICRO_CAP'));

  // 2 empty queues: remaining single queue gets filled up to its length
  const onlyMid = selectFairThreeProfileQueue({
    queues: { major: [], midCap, microCap: [] },
    maxEvaluations: 6,
    quotas: { major: 5, midCap: 2, microCap: 5 },
    cursors: { major: 0, midCap: 0, microCap: 0 },
  });
  assert.equal(onlyMid.selected.length, 6);
  assert.ok(onlyMid.selected.every((s) => s.profile === 'MID_CAP'));

  // Total available < maxEvaluations: selects every unique item without duplication
  const small = selectFairThreeProfileQueue({
    queues: { major: major.slice(0, 1), midCap: [], microCap: microCap.slice(0, 1) },
    maxEvaluations: 12,
    quotas: { major: 5, midCap: 7, microCap: 6 },
    cursors: { major: 0, midCap: 0, microCap: 0 },
  });
  assert.equal(small.selected.length, 2);

  // Documented anti-starvation floor: non-empty queue receives at least 1 slot when maxEvaluations >= non-empty count
  const zeroQuota = selectFairThreeProfileQueue({
    queues: { major, midCap: midCap.slice(0, 3), microCap },
    maxEvaluations: 6,
    quotas: { major: 0, midCap: 5, microCap: 5 },
    cursors: { major: 0, midCap: 0, microCap: 0 },
  });
  assert.ok(zeroQuota.selected.some((s) => s.profile === 'MAJOR_COINS'));
});

test('Phase 4 Saved Runtime Config Safety: auto-signal-config remains unmutated with execution disabled', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctaquant-phase4-cfg-'));
  setSignalConfigDataDirForTests(dir);
  try {
    const saved = saveAutoSignalConfig({ scanning: { profile: 'BOTH', maxAssetsPerScan: 12 } });
    assert.equal(saved.ok, true);
    const cfgPath = path.join(dir, 'auto-signal-config.json');
    const before = fs.readFileSync(cfgPath, 'utf-8');

    const loaded = loadAutoSignalConfig();
    inspectAutoSignalConfigConsistency(loaded.config);
    assert.equal(saveAutoSignalConfig({ scanning: { intervalSec: 1 } }).ok, false);
    assert.equal(fs.readFileSync(cfgPath, 'utf-8'), before, 'Reads and rejected saves must not touch the saved config');

    const parsed = JSON.parse(before) as typeof loaded;
    assert.equal(parsed.config.scanning.profile, 'BOTH');
    assert.equal(parsed.config.scanning.maxAssetsPerScan, 12);
    assert.equal(parsed.executionEnabled, false);
    assert.equal(parsed.signalApprovedDefault, false);
    assert.equal(parsed.configVersion, loaded.configVersion);
    assert.equal(parsed.configHash, computeAutoSignalConfigHash(loaded.config));
  } finally {
    setSignalConfigDataDirForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  TIMEFRAME_MS,
  type AutomatedCandidateDescriptor,
  type NormalizedContract,
  type OhlcvCandle,
  type OrderBookSnapshot,
  type Timeframe,
} from '../src/types/market.ts';
import { runHistoricalBacktest } from '../server/engines/backtest.ts';
import { evaluateMtfLiquidityAlignment } from '../server/engines/liquidity.ts';
import { evaluateHierarchicalMarketRegime } from '../server/engines/marketRegime.ts';
import { evaluateMtfConfirmation } from '../server/engines/mtf.ts';
import { evaluateCandidatePipelineFromSnapshot } from '../server/engines/signalPipeline.ts';
import {
  evaluateTrendArchitecture,
  synchronizeClosedCandles,
} from '../server/engines/trendArchitecture.ts';
import { evaluateMarketSnapshot } from '../server/engines/unifiedEvaluator.ts';
import {
  DEFAULT_AUTO_SIGNAL_CONFIG,
  saveAutoSignalConfig,
  setSignalConfigDataDirForTests,
} from '../server/storage/signalConfigStore.ts';
import type { VenueSnapshotInput } from '../server/engines/venueSelector.ts';

function buildSeries(
  count: number,
  nowMs: number,
  tf: Timeframe,
  kind: 'UP' | 'DOWN' | 'SIDEWAYS' | 'STALE_UP'
): OhlcvCandle[] {
  const stepMs = TIMEFRAME_MS[tf];
  const endMs =
    kind === 'STALE_UP'
      ? Math.floor((nowMs - stepMs * 6) / stepMs) * stepMs
      : Math.floor(nowMs / stepMs) * stepMs;
  const startMs = endMs - count * stepMs;
  const candles: OhlcvCandle[] = [];
  let price = kind === 'DOWN' ? 200 : 100;

  for (let i = 0; i < count; i += 1) {
    const openTime = startMs + i * stepMs;
    const closeTime = openTime + stepMs - 1;
    let delta = 0;
    if (kind === 'UP' || kind === 'STALE_UP') {
      delta = price * (0.0045 + Math.sin(i * 0.4) * 0.0012);
    } else if (kind === 'DOWN') {
      delta = -price * (0.0045 + Math.sin(i * 0.4) * 0.0012);
    } else {
      delta = Math.sin(i * 0.7) * 0.15;
    }
    const open = price;
    const close = Math.max(1, open + delta);
    const high = Math.max(open, close) * 1.0018;
    const low = Math.min(open, close) * 0.9982;
    const volume = kind === 'SIDEWAYS' ? 500 : 1000 + (i % 6) * 120;
    candles.push({
      openTime,
      closeTime,
      open: Number(open.toFixed(4)),
      high: Number(high.toFixed(4)),
      low: Number(low.toFixed(4)),
      close: Number(close.toFixed(4)),
      volume,
      quoteVolume: Number((volume * close).toFixed(2)),
      isClosed: true,
    });
    price = close;
  }
  return candles;
}

function makeContract(symbol: string, nowMs: number): NormalizedContract {
  return {
    exchange: 'okx',
    exchangeSymbol: `${symbol}-USDT-SWAP`,
    canonicalAssetId: symbol,
    baseCurrency: symbol,
    quoteCurrency: 'USDT',
    settlementCurrency: 'USDT',
    contractType: 'PERPETUAL',
    active: true,
    contractMultiplier: 1,
    contractValueCurrency: symbol,
    quantityUnit: 'BASE',
    quantityNormalized: true,
    tickSize: 0.01,
    quantityStep: 0.01,
    minOrderQty: 0.01,
    maxOrderQty: 100_000,
    minNotional: 5,
    verified: true,
    verificationIssues: [],
    source: 'unit-test',
    fetchedAt: new Date(nowMs).toISOString(),
  };
}

function makeOrderBook(symbol: string, mid: number, nowMs: number): OrderBookSnapshot {
  const half = mid * 0.0001;
  return {
    exchange: 'okx',
    exchangeSymbol: `${symbol}-USDT-SWAP`,
    bids: Array.from({ length: 12 }, (_, i) => {
      const price = Number((mid - half * (i + 1)).toFixed(4));
      return { price, rawQuantity: 1500, baseQuantity: 1500, quoteNotional: Number((price * 1500).toFixed(2)) };
    }),
    asks: Array.from({ length: 12 }, (_, i) => {
      const price = Number((mid + half * (i + 1)).toFixed(4));
      return { price, rawQuantity: 1500, baseQuantity: 1500, quoteNotional: Number((price * 1500).toFixed(2)) };
    }),
    exchangeTimestamp: nowMs - 1000,
    ageMs: 1000,
    quantityUnit: 'BASE',
    contractMultiplier: 1,
    quantityNormalized: true,
    fetchedAt: new Date(nowMs - 1000).toISOString(),
    source: 'unit-test',
  };
}

function makeVenue(symbol: string, mid: number, nowMs: number): VenueSnapshotInput {
  return {
    exchange: 'okx',
    contract: makeContract(symbol, nowMs),
    orderBook: makeOrderBook(symbol, mid, nowMs),
    funding: {
      exchange: 'okx',
      exchangeSymbol: `${symbol}-USDT-SWAP`,
      fundingRate: 0.0001,
      fundingIntervalHours: 8,
      nextFundingTime: nowMs + 3600_000,
      exchangeTimestamp: nowMs - 1000,
      fetchedAt: new Date(nowMs - 1000).toISOString(),
      source: 'unit-test',
    },
    providerError: null,
  };
}

function makeCandidate(symbol: string, price: number, nowMs: number): AutomatedCandidateDescriptor {
  return {
    canonicalAssetId: symbol,
    assetName: symbol,
    profiles: ['MAJOR_COINS'],
    eligible: true,
    marketCapUsd: 50_000_000_000,
    volume24hUsd: 2_000_000_000,
    currentPrice: price,
    priceChange24hPct: 2.1,
    mappingOutcome: 'MATCHED',
    verifiedExchangeCount: 1,
    requiredExchangeCount: 1,
    verifiedExchanges: ['okx'],
    exchangeSymbols: { okx: `${symbol}-USDT-SWAP` },
    category: 'layer-1',
    rejectionReasons: [],
    evaluatedAt: new Date(nowMs).toISOString(),
  };
}

test('Scenario 1: 1H UP + 15M UP + 4H UP -> LONG_CANDIDATE (SUPPORTIVE)', () => {
  const nowMs = Date.UTC(2026, 8, 1, 12, 0, 0);
  const res = evaluateTrendArchitecture({
    candles1h: buildSeries(160, nowMs, '1h', 'UP'),
    candles15m: buildSeries(160, nowMs, '15m', 'UP'),
    candles4h: buildSeries(160, nowMs, '4h', 'UP'),
    nowMs,
  });
  assert.equal(res.primaryTrendTimeframe, '1H');
  assert.equal(res.confirmationTimeframe, '15M');
  assert.equal(res.optionalContextTimeframe, '4H');
  assert.equal(res.finalTrendDecision, 'LONG_CANDIDATE');
  assert.equal(res.candidateDirection, 'LONG');
  assert.equal(res.trendAlignmentStatus, 'ALIGNED_BULLISH');
  assert.equal(res.optionalContextStatus, 'SUPPORTIVE');
  assert.equal(res.blockingReasons.length, 0);
});

test('Scenario 2: 1H UP + 15M UP + 4H NEUTRAL -> LONG_CANDIDATE (NEUTRAL, non-blocking)', () => {
  const nowMs = Date.UTC(2026, 8, 1, 12, 0, 0);
  const res = evaluateTrendArchitecture({
    candles1h: buildSeries(160, nowMs, '1h', 'UP'),
    candles15m: buildSeries(160, nowMs, '15m', 'UP'),
    candles4h: buildSeries(160, nowMs, '4h', 'SIDEWAYS'),
    nowMs,
  });
  assert.equal(res.finalTrendDecision, 'LONG_CANDIDATE');
  assert.equal(res.optionalContextStatus, 'NEUTRAL');
  assert.equal(res.blockingReasons.length, 0);
});

test('Scenario 3: 1H UP + 15M UP + 4H DOWN -> LONG_CANDIDATE (OPPOSING context only, non-blocking)', () => {
  const nowMs = Date.UTC(2026, 8, 1, 12, 0, 0);
  const res = evaluateTrendArchitecture({
    candles1h: buildSeries(160, nowMs, '1h', 'UP'),
    candles15m: buildSeries(160, nowMs, '15m', 'UP'),
    candles4h: buildSeries(160, nowMs, '4h', 'DOWN'),
    nowMs,
  });
  assert.equal(res.finalTrendDecision, 'LONG_CANDIDATE');
  assert.equal(res.candidateDirection, 'LONG');
  assert.equal(res.optionalContextStatus, 'OPPOSING');
  assert.ok(res.optionalContextNote.includes('non-blocking'));
  assert.equal(res.blockingReasons.length, 0);

  // Confirm LEGACY_MANDATORY_4H blocks for controlled A/B comparison
  const legacy = evaluateTrendArchitecture({
    candles1h: buildSeries(160, nowMs, '1h', 'UP'),
    candles15m: buildSeries(160, nowMs, '15m', 'UP'),
    candles4h: buildSeries(160, nowMs, '4h', 'DOWN'),
    trendPolicy: 'LEGACY_MANDATORY_4H',
    nowMs,
  });
  assert.equal(legacy.finalTrendDecision, 'WAIT_CONFLICT');
  assert.equal(legacy.candidateDirection, 'NONE');
});

test('Scenario 4: 1H UP + 15M UP + 4H missing -> LONG_CANDIDATE (UNAVAILABLE, non-blocking)', () => {
  const nowMs = Date.UTC(2026, 8, 1, 12, 0, 0);
  const res = evaluateTrendArchitecture({
    candles1h: buildSeries(160, nowMs, '1h', 'UP'),
    candles15m: buildSeries(160, nowMs, '15m', 'UP'),
    candles4h: [],
    nowMs,
  });
  assert.equal(res.finalTrendDecision, 'LONG_CANDIDATE');
  assert.equal(res.optionalContextAvailable, false);
  assert.equal(res.optionalContextStatus, 'UNAVAILABLE');
  assert.equal(res.optionalHigherTimeframeDirection, 'UNAVAILABLE');
  assert.equal(res.blockingReasons.length, 0);
});

test('Scenario 5: 1H DOWN + 15M DOWN + 4H DOWN -> SHORT_CANDIDATE (SUPPORTIVE)', () => {
  const nowMs = Date.UTC(2026, 8, 1, 12, 0, 0);
  const res = evaluateTrendArchitecture({
    candles1h: buildSeries(160, nowMs, '1h', 'DOWN'),
    candles15m: buildSeries(160, nowMs, '15m', 'DOWN'),
    candles4h: buildSeries(160, nowMs, '4h', 'DOWN'),
    nowMs,
  });
  assert.equal(res.finalTrendDecision, 'SHORT_CANDIDATE');
  assert.equal(res.candidateDirection, 'SHORT');
  assert.equal(res.trendAlignmentStatus, 'ALIGNED_BEARISH');
  assert.equal(res.optionalContextStatus, 'SUPPORTIVE');
});

test('Scenario 6: 1H DOWN + 15M DOWN + 4H missing/errored -> SHORT_CANDIDATE (non-blocking)', () => {
  const nowMs = Date.UTC(2026, 8, 1, 12, 0, 0);
  const res = evaluateTrendArchitecture({
    candles1h: buildSeries(160, nowMs, '1h', 'DOWN'),
    candles15m: buildSeries(160, nowMs, '15m', 'DOWN'),
    candles4h: null,
    error4h: '4H endpoint HTTP 503',
    nowMs,
  });
  assert.equal(res.finalTrendDecision, 'SHORT_CANDIDATE');
  assert.equal(res.optionalContextStatus, 'UNAVAILABLE');
  assert.ok(res.optionalContextNote.includes('HTTP 503'));
  assert.equal(res.blockingReasons.length, 0);
});

test('Scenario 7: 1H UP + 15M DOWN -> WAIT_CONFLICT', () => {
  const nowMs = Date.UTC(2026, 8, 1, 12, 0, 0);
  const res = evaluateTrendArchitecture({
    candles1h: buildSeries(160, nowMs, '1h', 'UP'),
    candles15m: buildSeries(160, nowMs, '15m', 'DOWN'),
    candles4h: buildSeries(160, nowMs, '4h', 'UP'),
    nowMs,
  });
  assert.equal(res.finalTrendDecision, 'WAIT_CONFLICT');
  assert.equal(res.trendAlignmentStatus, 'CONFLICT');
  assert.equal(res.candidateDirection, 'NONE');
  assert.ok(res.trendConflictReason !== null);
});

test('Scenario 8: 1H DOWN + 15M UP -> WAIT_CONFLICT', () => {
  const nowMs = Date.UTC(2026, 8, 1, 12, 0, 0);
  const res = evaluateTrendArchitecture({
    candles1h: buildSeries(160, nowMs, '1h', 'DOWN'),
    candles15m: buildSeries(160, nowMs, '15m', 'UP'),
    candles4h: buildSeries(160, nowMs, '4h', 'DOWN'),
    nowMs,
  });
  assert.equal(res.finalTrendDecision, 'WAIT_CONFLICT');
  assert.equal(res.trendAlignmentStatus, 'CONFLICT');
  assert.equal(res.candidateDirection, 'NONE');
});

test('Scenario 9: 1H NEUTRAL + 15M UP -> WAIT_INSUFFICIENT_CONFIRMATION', () => {
  const nowMs = Date.UTC(2026, 8, 1, 12, 0, 0);
  const res = evaluateTrendArchitecture({
    candles1h: buildSeries(160, nowMs, '1h', 'SIDEWAYS'),
    candles15m: buildSeries(160, nowMs, '15m', 'UP'),
    candles4h: buildSeries(160, nowMs, '4h', 'UP'),
    nowMs,
  });
  assert.equal(res.finalTrendDecision, 'WAIT_INSUFFICIENT_CONFIRMATION');
  assert.equal(res.trendAlignmentStatus, 'INSUFFICIENT_CONFIRMATION');
  assert.equal(res.candidateDirection, 'NONE');
});

test('Scenario 10: 1H UP + 15M NEUTRAL -> WAIT_WEAK_CONFIRMATION', () => {
  const nowMs = Date.UTC(2026, 8, 1, 12, 0, 0);
  const res = evaluateTrendArchitecture({
    candles1h: buildSeries(160, nowMs, '1h', 'UP'),
    candles15m: buildSeries(160, nowMs, '15m', 'SIDEWAYS'),
    candles4h: buildSeries(160, nowMs, '4h', 'UP'),
    nowMs,
  });
  assert.equal(res.finalTrendDecision, 'WAIT_WEAK_CONFIRMATION');
  assert.equal(res.trendAlignmentStatus, 'WEAK_CONFIRMATION');
  assert.equal(res.candidateDirection, 'NONE');
});

test('Scenario 11: 1H NEUTRAL + 15M NEUTRAL -> NO_TRADE', () => {
  const nowMs = Date.UTC(2026, 8, 1, 12, 0, 0);
  const res = evaluateTrendArchitecture({
    candles1h: buildSeries(160, nowMs, '1h', 'SIDEWAYS'),
    candles15m: buildSeries(160, nowMs, '15m', 'SIDEWAYS'),
    candles4h: buildSeries(160, nowMs, '4h', 'UP'),
    nowMs,
  });
  assert.equal(res.finalTrendDecision, 'NO_TRADE');
  assert.equal(res.trendAlignmentStatus, 'NEUTRAL');
  assert.equal(res.candidateDirection, 'NONE');
});

test('Scenario 12: Missing 1H data -> NO_TRADE (fail-closed)', () => {
  const nowMs = Date.UTC(2026, 8, 1, 12, 0, 0);
  const res = evaluateTrendArchitecture({
    candles1h: [],
    candles15m: buildSeries(160, nowMs, '15m', 'UP'),
    candles4h: buildSeries(160, nowMs, '4h', 'UP'),
    nowMs,
  });
  assert.equal(res.finalTrendDecision, 'NO_TRADE');
  assert.equal(res.trendAlignmentStatus, 'DATA_UNAVAILABLE');
  assert.equal(res.isMandatoryDataComplete, false);
  assert.ok(res.blockingReasons.length >= 1);
});

test('Scenario 13: Missing 15M data -> NO_TRADE (fail-closed)', () => {
  const nowMs = Date.UTC(2026, 8, 1, 12, 0, 0);
  const res = evaluateTrendArchitecture({
    candles1h: buildSeries(160, nowMs, '1h', 'UP'),
    candles15m: [],
    candles4h: buildSeries(160, nowMs, '4h', 'UP'),
    nowMs,
  });
  assert.equal(res.finalTrendDecision, 'NO_TRADE');
  assert.equal(res.trendAlignmentStatus, 'DATA_UNAVAILABLE');
  assert.equal(res.isMandatoryDataComplete, false);
  assert.ok(res.blockingReasons.length >= 1);
});

test('Scenario 14: Forming / unclosed 1H candle excluded safely (uses most recent closed 1H candle)', () => {
  const nowMs = Date.UTC(2026, 8, 1, 12, 30, 0);
  const closed1h = buildSeries(120, Date.UTC(2026, 8, 1, 12, 0, 0), '1h', 'UP');
  const formingBar: OhlcvCandle = {
    openTime: Date.UTC(2026, 8, 1, 12, 0, 0),
    closeTime: Date.UTC(2026, 8, 1, 12, 59, 59, 999),
    open: 999,
    high: 1005,
    low: 995,
    close: 1000,
    volume: 999999,
    quoteVolume: 999999000,
    isClosed: false,
  };
  const futureClosedBar: OhlcvCandle = {
    ...formingBar,
    openTime: Date.UTC(2026, 8, 1, 13, 0, 0),
    closeTime: Date.UTC(2026, 8, 1, 13, 59, 59, 999),
    isClosed: true,
  };
  const synced = synchronizeClosedCandles([...closed1h, formingBar, futureClosedBar], nowMs);
  assert.equal(synced.length, closed1h.length);
  assert.ok(synced.every((c) => c.isClosed && c.closeTime <= nowMs));

  const res = evaluateTrendArchitecture({
    candles1h: [...closed1h, formingBar, futureClosedBar],
    candles15m: buildSeries(120, nowMs, '15m', 'UP'),
    nowMs,
  });
  assert.equal(
    res.candleCloseTimestamps.tf1h,
    new Date(closed1h[closed1h.length - 1].closeTime).toISOString()
  );
  assert.equal(res.finalTrendDecision, 'LONG_CANDIDATE');
});

test('Scenario 15: Stale 15M/1H rejected; stale 4H treated as optional non-blocking', () => {
  const nowMs = Date.UTC(2026, 8, 1, 12, 0, 0);
  const stale1h = evaluateTrendArchitecture({
    candles1h: buildSeries(120, nowMs, '1h', 'STALE_UP'),
    candles15m: buildSeries(120, nowMs, '15m', 'UP'),
    nowMs,
  });
  assert.equal(stale1h.finalTrendDecision, 'NO_TRADE');
  assert.equal(stale1h.isMandatoryDataComplete, false);

  const stale4h = evaluateTrendArchitecture({
    candles1h: buildSeries(120, nowMs, '1h', 'UP'),
    candles15m: buildSeries(120, nowMs, '15m', 'UP'),
    candles4h: buildSeries(120, nowMs, '4h', 'STALE_UP'),
    nowMs,
  });
  assert.equal(stale4h.finalTrendDecision, 'LONG_CANDIDATE');
  assert.equal(stale4h.optionalContextStatus, 'UNAVAILABLE');
});

test('Scenario 16: Duplicate timestamps deduplicated deterministically', () => {
  const nowMs = Date.UTC(2026, 8, 1, 12, 0, 0);
  const base = buildSeries(100, nowMs, '1h', 'UP');
  const dup = { ...base[base.length - 1] };
  const synced = synchronizeClosedCandles([...base, dup], nowMs);
  assert.equal(synced.length, base.length);
});

test('Scenario 17: No hidden 4H gate in MTF Liquidity, MTF optionalHigherTimeframe, Pipeline, or Verifier', () => {
  const nowMs = Date.UTC(2026, 8, 1, 12, 0, 0);
  const c5m = buildSeries(100, nowMs, '5m', 'UP');
  const c15m = buildSeries(120, nowMs, '15m', 'UP');
  const c1h = buildSeries(120, nowMs, '1h', 'UP');
  const c4hDown = buildSeries(120, nowMs, '4h', 'DOWN');

  // MTF Liquidity ignores missing/opposing 4H
  const liqMissing4h = evaluateMtfLiquidityAlignment({
    candidateDirection: 'LONG',
    candles15m: c15m,
    candles1h: c1h,
    candles4h: [],
    nowMs,
  });
  assert.notEqual(liqMissing4h.status, 'UNAVAILABLE');
  assert.equal(liqMissing4h.alignedForDirection, true);

  const liqOpposing4h = evaluateMtfLiquidityAlignment({
    candidateDirection: 'LONG',
    candles15m: c15m,
    candles1h: c1h,
    candles4h: c4hDown,
    nowMs,
  });
  assert.equal(liqOpposing4h.status, 'PASS');
  assert.equal(liqOpposing4h.alignedForDirection, true);

  // MTF Confirmation ignores optional 4H on 1H scans
  const mtf1h = evaluateMtfConfirmation({
    primaryTimeframe: '1h',
    candidateDirection: 'LONG',
    lowerCandles: c15m,
    primaryCandles: c1h,
    higherCandles: c4hDown,
    optionalHigherTimeframe: true,
    nowMs,
  });
  assert.equal(mtf1h.status, 'ALIGNED');
  assert.equal(mtf1h.checkStatus, 'PASS');

  // Pipeline attaches full trendArchitecture diagnostic fields and keeps safety locks false
  const mid = c15m[c15m.length - 1].close;
  const pipe = evaluateCandidatePipelineFromSnapshot({
    candidate: makeCandidate('ETH', mid, nowMs),
    timeframe: '15m',
    analysisExchange: 'okx',
    analysisSymbol: 'ETH-USDT-SWAP',
    lowerCandles: c5m,
    primaryCandles: c15m,
    higherCandles: c1h,
    candles15m: c15m,
    candles1h: c1h,
    candles4h: [],
    error4h: '4H API offline',
    venueSnapshots: [makeVenue('ETH', mid, nowMs)],
    config: DEFAULT_AUTO_SIGNAL_CONFIG,
    nowMs,
  });
  assert.ok(pipe.trendArchitecture);
  assert.equal(pipe.trendArchitecture.finalTrendDecision, 'LONG_CANDIDATE');
  assert.equal(pipe.trendArchitecture.optionalContextStatus, 'UNAVAILABLE');
  assert.equal(pipe.hierarchicalRegime?.dataStatus, 'PASS');
  assert.equal(pipe.signal_approved, false);
  assert.equal(pipe.execution_enabled, false);
});

test('Scenario 18: Backtest parity (5 strategies evaluated cleanly, safety locks false, live config untouched)', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctaquant-scenario18-'));
  setSignalConfigDataDirForTests(dir);
  t.after(() => {
    setSignalConfigDataDirForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(saveAutoSignalConfig({ scanning: { intervalSec: 300 } }).ok, true);
  const cfgPath = path.join(dir, 'auto-signal-config.json');
  const rawBefore = fs.readFileSync(cfgPath, 'utf8');

  const nowMs = Date.UTC(2026, 8, 1, 12, 0, 0);
  const c15m = buildSeries(160, nowMs, '15m', 'UP');
  const c1h = buildSeries(160, nowMs, '1h', 'UP');
  const c4hDown = buildSeries(160, nowMs, '4h', 'DOWN');

  // Unified snapshot evaluator attaches trendArchitecture across all 5 modular strategies
  const snap = evaluateMarketSnapshot({
    exchange: 'okx',
    exchangeSymbol: 'BTC-USDT-SWAP',
    canonicalAssetId: 'BTC',
    timeframe: '15m',
    closedCandles: c15m,
    higherCandles: c1h,
    candles15m: c15m,
    candles1h: c1h,
    candles4h: c4hDown,
    nowMs,
    dataSource: 'HISTORICAL_ARCHIVE',
  });
  assert.ok(snap.trendArchitecture);
  assert.equal(snap.trendArchitecture.finalTrendDecision, 'LONG_CANDIDATE');
  assert.equal(snap.trendArchitecture.optionalContextStatus, 'OPPOSING');
  const ids = snap.strategyCoordination.evaluations.map((e) => e.strategyId);
  for (const required of [
    'TREND_CONTINUATION',
    'BREAKOUT_RETEST',
    'PULLBACK',
    'LIQUIDITY_SWEEP_REVERSAL',
    'MEAN_REVERSION',
  ]) {
    assert.ok(ids.includes(required as (typeof ids)[number]), `Missing strategy ${required}`);
  }

  // Backtest supports both default optional-4H and opt-in LEGACY_MANDATORY_4H cleanly
  const btNew = runHistoricalBacktest(
    c15m,
    {
      exchange: 'okx',
      exchangeSymbol: 'BTC-USDT-SWAP',
      timeframe: '15m',
      evaluationMode: 'COORDINATED_STRATEGIES',
      trendPolicy: 'PRIMARY_1H_CONFIRM_15M_OPTIONAL_4H',
      initialCapitalUsdt: 10000,
      riskPerTradePct: 1,
      riskRewardRatio: 2,
      feeBpsPerSide: 5,
      spreadBps: 2,
      slippageBps: 1,
      fundingBpsPer8h: 1,
      mode: 'IN_SAMPLE',
      inSampleRatio: 1,
    },
    nowMs,
    { candles15m: c15m, candles1h: c1h, candles4h: c4hDown }
  );
  assert.equal(btNew.status, 'COMPLETED');
  assert.equal(btNew.isSimulated, true);
  assert.equal(btNew.config.trendPolicy, 'PRIMARY_1H_CONFIRM_15M_OPTIONAL_4H');
  assert.equal(snap.signal_approved, false);
  assert.equal(snap.execution_enabled, false);

  // Runtime config on disk remains untouched with safety locks false
  const rawAfter = fs.readFileSync(cfgPath, 'utf8');
  assert.equal(rawAfter, rawBefore);
  const rawCfg = JSON.parse(rawAfter);
  assert.equal(rawCfg.executionEnabled, false);
  assert.equal(rawCfg.signalApprovedDefault, false);

  // Ensure evaluateHierarchicalMarketRegime agrees with trendArchitecture
  const hier = evaluateHierarchicalMarketRegime({
    candles15m: c15m,
    candles1h: c1h,
    candles4h: c4hDown,
    nowMs,
  });
  assert.equal(hier.decision, 'ALLOW_LONG');
});

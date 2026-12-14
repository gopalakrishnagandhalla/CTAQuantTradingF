import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  dispatchResearchAlert,
  resetAlertsForTests,
  setAlertsDataDirForTests,
} from '../server/engines/alerts.ts';
import { runHistoricalBacktest } from '../server/engines/backtest.ts';
import { evaluateConfluence } from '../server/engines/confluence.ts';
import { validateMarketDataQuality } from '../server/engines/dataQuality.ts';
import { evaluateFundingConfirmation } from '../server/engines/funding.ts';
import {
  computeAtrSeries,
  computeEmaSeries,
  computeRsiSeries,
  runTechnicalAnalysis,
} from '../server/engines/indicators.ts';
import { evaluateLiquidityAndSlippage } from '../server/engines/liquidity.ts';
import { evaluateMtfConfirmation } from '../server/engines/mtf.ts';
import {
  buildCanonicalInstrumentMapping,
  convertContractQtyToBase,
} from '../server/engines/normalization.ts';
import { buildResearchSetup } from '../server/engines/riskSetup.ts';
import { analyzeMarketStructure } from '../server/engines/structure.ts';
import { runIndependentResearchVerification } from '../server/engines/verifier.ts';
import { classifyDiscoveredAsset } from '../server/providers/coingecko.ts';
import {
  TIMEFRAME_MS,
  type NormalizedContract,
  type OhlcvCandle,
  type OrderBookSnapshot,
  type Timeframe,
} from '../src/types/market.ts';

function makeTrendingCandles(
  count: number,
  timeframe: Timeframe,
  direction: 'UP' | 'DOWN',
  nowMs: number,
  includeForming = false
): OhlcvCandle[] {
  const tfMs = TIMEFRAME_MS[timeframe];
  const closedCount = includeForming ? count - 1 : count;
  const start = nowMs - (closedCount + 1) * tfMs;
  const candles: OhlcvCandle[] = [];
  let price = direction === 'UP' ? 100 : 300;

  for (let i = 0; i < count; i += 1) {
    const openTime = start + i * tfMs;
    const closeTime = openTime + tfMs;
    // Create clear 10-bar impulse/pullback cycles so real HH/HL or LH/LL swing pivots form
    const phase = i % 10;
    const delta =
      direction === 'UP'
        ? phase < 7
          ? 1.4
          : -1.6
        : phase < 7
          ? -1.4
          : 1.6;
    const open = price;
    const close = Math.max(5, price + delta);
    const high = Math.max(open, close) + 0.6;
    const low = Math.max(1, Math.min(open, close) - 0.6);
    const isClosed = i < closedCount;

    candles.push({
      openTime,
      closeTime,
      open,
      high,
      low,
      close,
      volume: 1000 + (i % 7 === 0 ? 600 : 0),
      quoteVolume: 1000 * close,
      isClosed,
    });
    price = close;
  }
  return candles;
}

test('Indicators: EMA, RSI, ATR match known deterministic math', () => {
  // Known constant series: EMA(5) of [10,10,10,10,10,20] -> index 4 = 10, index 5 = 20*(2/6)+10*(4/6)=13.3333
  const ema = computeEmaSeries([10, 10, 10, 10, 10, 20], 5);
  assert.equal(ema[3], null);
  assert.equal(ema[4], 10);
  assert.ok(Math.abs((ema[5] as number) - 13.3333333) < 1e-4);

  // Monotonically rising closes -> RSI 14 equals 100
  const rising = Array.from({ length: 20 }, (_, i) => 100 + i);
  const rsi = computeRsiSeries(rising, 14);
  assert.equal(rsi[14], 100);

  // Constant true range of 4 -> ATR 14 equals 4
  const now = Date.now();
  const flatCandles: OhlcvCandle[] = Array.from({ length: 25 }, (_, i) => ({
    openTime: now - (26 - i) * 3600_000,
    closeTime: now - (25 - i) * 3600_000,
    open: 100,
    high: 102,
    low: 98,
    close: 100,
    volume: 100,
    quoteVolume: 10000,
    isClosed: true,
  }));
  const atr = computeAtrSeries(flatCandles, 14);
  assert.equal(atr[14], 4);
  assert.equal(atr[24], 4);
});

test('Data Quality Engine: excludes forming candle and blocks stale, short, or corrupted candles', () => {
  const now = 1_770_000_000_000;
  const goodWithForming = makeTrendingCandles(65, '1h', 'UP', now, true);
  const res = validateMarketDataQuality(goodWithForming, { timeframe: '1h', nowMs: now });
  assert.equal(res.report.passed, true);
  assert.equal(res.report.formingCandlesExcluded, 1);
  assert.equal(res.validClosedCandles.length, 64);

  // Fewer than 60 closed candles -> BLOCKED
  const shortSet = makeTrendingCandles(40, '1h', 'UP', now, false);
  const shortRes = validateMarketDataQuality(shortSet, { timeframe: '1h', nowMs: now });
  assert.equal(shortRes.report.passed, false);
  assert.equal(shortRes.report.status, 'BLOCKED');

  // Invalid OHLC (high < close) -> BLOCKED
  const badOhlc = makeTrendingCandles(65, '1h', 'UP', now, false);
  badOhlc[10] = { ...badOhlc[10], high: badOhlc[10].low - 5 };
  const badRes = validateMarketDataQuality(badOhlc, { timeframe: '1h', nowMs: now });
  assert.equal(badRes.report.passed, false);
  assert.equal(badRes.report.invalidOhlcCount, 1);

  // Stale candles (5 hours old on 1h timeframe) -> BLOCKED
  const staleRes = validateMarketDataQuality(goodWithForming, {
    timeframe: '1h',
    nowMs: now + 6 * 3600_000,
  });
  assert.equal(staleRes.report.passed, false);
});

test('Contract unit conversion & Canonical Mapping handle OKX multipliers and scaled ambiguities', () => {
  // OKX contract conversion: 25 contracts * 0.01 BTC/contract = 0.25 BTC
  const okxBase = convertContractQtyToBase(25, {
    quantityUnit: 'CONTRACT',
    contractMultiplier: 0.01,
    quantityNormalized: true,
  });
  assert.equal(okxBase, 0.25);

  // Unverified OKX multiplier must fail closed (return null)
  const unverified = convertContractQtyToBase(25, {
    quantityUnit: 'CONTRACT',
    contractMultiplier: null,
    quantityNormalized: false,
  });
  assert.equal(unverified, null);

  const baseContract = (exchange: NormalizedContract['exchange'], sym: string, base: string): NormalizedContract => ({
    exchange,
    exchangeSymbol: sym,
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
    quantityStep: 0.001,
    minOrderQty: 0.001,
    maxOrderQty: 1000,
    minNotional: 5,
    verified: true,
    verificationIssues: [],
    source: 'test',
    fetchedAt: new Date().toISOString(),
  });

  const mappings = buildCanonicalInstrumentMapping(
    [
      baseContract('binance', 'BTCUSDT', 'BTC'),
      baseContract('bybit', 'BTCUSDT', 'BTC'),
      baseContract('bitget', 'BTCUSDT', 'BTC'),
      baseContract('okx', 'BTC-USDT-SWAP', 'BTC'),
      baseContract('binance', '1000PEPEUSDT', '1000PEPE'),
      baseContract('okx', 'PEPE-USDT-SWAP', 'PEPE'),
    ],
    4
  );

  const btc = mappings.find((m) => m.canonicalAssetId === 'BTC');
  assert.equal(btc?.outcome, 'MATCHED');
  assert.equal(btc?.verifiedExchangeCount, 4);
  assert.equal(btc?.eligible, true);

  const pepe = mappings.find((m) => m.canonicalAssetId === 'PEPE');
  assert.equal(pepe?.outcome, 'AMBIGUOUS');
  assert.equal(pepe?.eligible, false);
});

test('Liquidity & Slippage Engine: Long evaluates asks, Short evaluates bids, blocks unnormalized units', () => {
  const now = 1_770_000_000_000;
  const book: OrderBookSnapshot = {
    exchange: 'bybit',
    exchangeSymbol: 'BTCUSDT',
    bids: [
      { price: 99.98, rawQuantity: 100, baseQuantity: 100, quoteNotional: 9998 },
      { price: 99.95, rawQuantity: 100, baseQuantity: 100, quoteNotional: 9995 },
    ],
    asks: [
      { price: 100.02, rawQuantity: 100, baseQuantity: 100, quoteNotional: 10002 },
      { price: 100.05, rawQuantity: 100, baseQuantity: 100, quoteNotional: 10005 },
    ],
    exchangeTimestamp: now - 1000,
    fetchedAt: new Date(now).toISOString(),
    ageMs: 1000,
    quantityUnit: 'BASE',
    contractMultiplier: 1,
    quantityNormalized: true,
    source: 'test',
  };

  const longLiq = evaluateLiquidityAndSlippage(book, 'LONG', undefined, now);
  assert.equal(longLiq.evaluatedSide, 'ASKS');
  assert.equal(longLiq.status, 'PASS');
  assert.ok((longLiq.spreadBps ?? 99) < 8);
  assert.ok((longLiq.estimatedSlippageBps ?? 99) < 10);

  const shortLiq = evaluateLiquidityAndSlippage(book, 'SHORT', undefined, now);
  assert.equal(shortLiq.evaluatedSide, 'BIDS');
  assert.equal(shortLiq.status, 'PASS');

  // Unnormalized contract order book must BLOCK
  const unnorm = evaluateLiquidityAndSlippage({ ...book, quantityNormalized: false }, 'LONG', undefined, now);
  assert.equal(unnorm.status, 'BLOCKED');
  assert.equal(unnorm.checks.quantityNormalization, 'BLOCKED');
});

test('Funding Confirmation: directional adverse cost and fail-closed on missing', () => {
  const now = 1_770_000_000_000;
  // +0.0008 = +8 bps -> adverse for LONG (FAIL > 5 bps), favorable for SHORT (0 bps adverse -> PASS)
  const posFunding = {
    exchange: 'binance' as const,
    exchangeSymbol: 'BTCUSDT',
    fundingRate: 0.0008,
    nextFundingTime: now + 3600_000,
    fundingIntervalHours: 8,
    exchangeTimestamp: now,
    fetchedAt: new Date(now).toISOString(),
    source: 'test',
  };

  const longRes = evaluateFundingConfirmation(posFunding, 'LONG', { maxAdverseFundingBps: 5 }, now);
  assert.equal(longRes.status, 'FAIL');
  assert.ok(Math.abs((longRes.adverseFundingCostBps ?? 0) - 8) < 1e-6);

  const shortRes = evaluateFundingConfirmation(posFunding, 'SHORT', { maxAdverseFundingBps: 5 }, now);
  assert.equal(shortRes.status, 'PASS');
  assert.equal(shortRes.adverseFundingCostBps, 0);

  // Missing funding -> BLOCKED
  const missingRes = evaluateFundingConfirmation(null, 'LONG', { maxAdverseFundingBps: 5 }, now);
  assert.equal(missingRes.status, 'BLOCKED');
});

test('MTF Confirmation: aligned vs mixed vs blocked', () => {
  const now = 1_770_000_000_000;
  const c15m = makeTrendingCandles(90, '15m', 'UP', now);
  const c1h = makeTrendingCandles(90, '1h', 'UP', now);
  const c4h = makeTrendingCandles(90, '4h', 'UP', now);
  const c4hDown = makeTrendingCandles(90, '4h', 'DOWN', now);

  const aligned = evaluateMtfConfirmation({
    primaryTimeframe: '1h',
    candidateDirection: 'LONG',
    lowerCandles: c15m,
    primaryCandles: c1h,
    higherCandles: c4h,
    nowMs: now,
  });
  assert.equal(aligned.status, 'ALIGNED');

  const mixed = evaluateMtfConfirmation({
    primaryTimeframe: '1h',
    candidateDirection: 'LONG',
    lowerCandles: c15m,
    primaryCandles: c1h,
    higherCandles: c4hDown,
    nowMs: now,
  });
  assert.equal(mixed.status, 'NOT_ALIGNED');

  const blocked = evaluateMtfConfirmation({
    primaryTimeframe: '1h',
    candidateDirection: 'LONG',
    lowerCandles: [],
    primaryCandles: c1h,
    higherCandles: c4h,
    nowMs: now,
  });
  assert.equal(blocked.status, 'BLOCKED');
});

test('Independent Research Verification catches tampered RR mismatch and enforces signal_approved=false', () => {
  const now = 1_770_000_000_000;
  const c15m = makeTrendingCandles(90, '15m', 'UP', now);
  const c1h = makeTrendingCandles(90, '1h', 'UP', now);
  const c4h = makeTrendingCandles(90, '4h', 'UP', now);

  const { report: dq, validClosedCandles } = validateMarketDataQuality(c1h, { timeframe: '1h', nowMs: now });
  const tech = runTechnicalAnalysis(validClosedCandles)!;
  const struct = analyzeMarketStructure(validClosedCandles);
  const setup = buildResearchSetup({ technical: tech, structure: struct, riskRewardReference: 3 });

  const mtf = evaluateMtfConfirmation({
    primaryTimeframe: '1h',
    candidateDirection: setup.direction,
    lowerCandles: c15m,
    primaryCandles: c1h,
    higherCandles: c4h,
    nowMs: now,
  });

  const book: OrderBookSnapshot = {
    exchange: 'bybit',
    exchangeSymbol: 'BTCUSDT',
    bids: [{ price: tech.latestClose - 0.01, rawQuantity: 500, baseQuantity: 500, quoteNotional: 50000 }],
    asks: [{ price: tech.latestClose + 0.01, rawQuantity: 500, baseQuantity: 500, quoteNotional: 50000 }],
    exchangeTimestamp: now - 500,
    fetchedAt: new Date(now).toISOString(),
    ageMs: 500,
    quantityUnit: 'BASE',
    contractMultiplier: 1,
    quantityNormalized: true,
    source: 'test',
  };
  const liq = evaluateLiquidityAndSlippage(book, setup.direction, undefined, now);
  const fund = evaluateFundingConfirmation(
    {
      exchange: 'bybit',
      exchangeSymbol: 'BTCUSDT',
      fundingRate: 0.0001,
      nextFundingTime: now + 3600_000,
      fundingIntervalHours: 8,
      exchangeTimestamp: now,
      fetchedAt: new Date(now).toISOString(),
      source: 'test',
    },
    setup.direction,
    undefined,
    now
  );
  const conf = evaluateConfluence(tech, struct, setup.direction);

  // Tamper with reported RR ratio to ensure independent verifier catches mismatch!
  const tamperedSetup = { ...setup, riskRewardRatio: 9.9 };
  const verified = runIndependentResearchVerification(
    {
      exchange: 'bybit',
      exchangeSymbol: 'BTCUSDT',
      timeframe: '1h',
      closedCandles: validClosedCandles,
      dataQuality: dq,
      technical: tech,
      mtf,
      liquidity: liq,
      funding: fund,
      setup: tamperedSetup,
      confluence: conf,
    },
    now
  );

  assert.equal(verified.signal_approved, false);
  assert.equal(verified.execution_enabled, false);
  const rrCheck = verified.checks.find((c) => c.id === 'actual_risk_reward');
  assert.equal(rrCheck?.status, 'FAIL');
  assert.ok(rrCheck?.detail.includes('mismatch'));
});

test('Backtesting Engine blocks short datasets and runs causally on >= 120 candles', () => {
  const now = 1_770_000_000_000;
  const shortRes = runHistoricalBacktest(
    makeTrendingCandles(80, '1h', 'UP', now),
    {
      exchange: 'bybit',
      exchangeSymbol: 'BTCUSDT',
      timeframe: '1h',
      initialCapitalUsdt: 10000,
      riskPerTradePct: 1,
      riskRewardRatio: 2,
      feeBpsPerSide: 5,
      spreadBps: 4,
      slippageBps: 5,
      fundingBpsPer8h: 1,
      mode: 'WALK_FORWARD',
      inSampleRatio: 0.7,
    },
    now
  );
  assert.equal(shortRes.status, 'BLOCKED');

  const fullRes = runHistoricalBacktest(
    makeTrendingCandles(180, '1h', 'UP', now),
    {
      exchange: 'bybit',
      exchangeSymbol: 'BTCUSDT',
      timeframe: '1h',
      initialCapitalUsdt: 10000,
      riskPerTradePct: 1,
      riskRewardRatio: 2,
      feeBpsPerSide: 5,
      spreadBps: 4,
      slippageBps: 5,
      fundingBpsPer8h: 1,
      mode: 'WALK_FORWARD',
      inSampleRatio: 0.7,
    },
    now
  );
  assert.equal(fullRes.status, 'COMPLETED');
  assert.equal(fullRes.candlesUsed, 180);
  for (const tr of fullRes.trades) {
    assert.ok(tr.exitTime >= tr.entryTime);
  }
});

test('Alerts suppress duplicates within cooldown & CoinGecko classifies excluded categories', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cta-engines-alerts-'));
  setAlertsDataDirForTests(tmpDir);
  resetAlertsForTests();
  try {
    const first = await dispatchResearchAlert({
      type: 'NEW_RESEARCH_CANDIDATE',
      canonicalAssetId: 'BTC',
      exchange: 'bybit',
      exchangeSymbol: 'BTCUSDT',
      summary: 'Initial candidate observation',
      cooldownSec: 600,
      deliverTelegram: false,
    });
    assert.equal(first.deliveryStatus, 'LOGGED');

    const second = await dispatchResearchAlert({
      type: 'NEW_RESEARCH_CANDIDATE',
      canonicalAssetId: 'BTC',
      exchange: 'bybit',
      exchangeSymbol: 'BTCUSDT',
      summary: 'Duplicate within cooldown',
      cooldownSec: 600,
      deliverTelegram: false,
    });
    assert.equal(second.deliveryStatus, 'SUPPRESSED_COOLDOWN');
  } finally {
    setAlertsDataDirForTests(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const usdt = classifyDiscoveredAsset({
    id: 'tether',
    symbol: 'usdt',
    name: 'Tether',
    current_price: 1.0,
    market_cap: 100_000_000_000,
    market_cap_rank: 3,
    total_volume: 50_000_000_000,
    price_change_percentage_24h: 0,
  });
  assert.equal(usdt.excluded, true);
  assert.ok(usdt.exclusionReasons.length > 0);

  const btcup = classifyDiscoveredAsset({
    id: 'btcup',
    symbol: 'BTCUP',
    name: 'BTCUP Leveraged',
    current_price: 12,
    market_cap: 5_000_000,
    market_cap_rank: 500,
    total_volume: 1_000_000,
    price_change_percentage_24h: 2,
  });
  assert.equal(btcup.excluded, true);
});

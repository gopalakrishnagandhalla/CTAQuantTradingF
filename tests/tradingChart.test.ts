import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeBollingerBands as serverBb,
  computeEmaSeries as serverEma,
  computeMacdSeries as serverMacd,
  computeRsiSeries as serverRsi,
} from '../server/engines/indicators.ts';
import type { OhlcvCandle, PublishedResearchSignal, StreamTickerTick } from '../src/types/market.ts';
import {
  applyLiveTickToCandles,
  checkSignalChartConsistency,
  computeBollingerBands as chartBb,
  computeEmaSeries as chartEma,
  computeMacdSeries as chartMacd,
  computeRsiSeries as chartRsi,
  computeVwapSeries,
  mergeAndNormalizeCandles,
} from '../src/utils/tradingChartMath.ts';

const BASE_TIME = 1_760_000_000_000 - (1_760_000_000_000 % 3_600_000);
const HOUR_MS = 3_600_000;

function makeCandles(count: number, startTime = BASE_TIME - count * HOUR_MS): OhlcvCandle[] {
  return Array.from({ length: count }, (_, i) => {
    const base = 100 + i * 0.2 + Math.sin(i / 4) * 3;
    return {
      openTime: startTime + i * HOUR_MS,
      closeTime: startTime + (i + 1) * HOUR_MS,
      open: base - 0.3,
      high: base + 1.2,
      low: base - 1.1,
      close: base + 0.4,
      volume: 1000 + (i % 7) * 150,
      quoteVolume: null,
      isClosed: true,
    };
  });
}

function assertSeriesEqual(a: Array<number | null>, b: Array<number | null>, label: string): void {
  assert.equal(a.length, b.length, `${label} length mismatch`);
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] === null || b[i] === null) {
      assert.equal(a[i], b[i], `${label} null mismatch at index ${i}`);
    } else {
      assert.ok(Math.abs((a[i] as number) - (b[i] as number)) < 1e-10, `${label} drift at ${i}: ${a[i]} vs ${b[i]}`);
    }
  }
}

test('Trading chart indicators match server strategy engine exactly (zero drift)', () => {
  const candles = makeCandles(240);
  const closes = candles.map((c) => c.close);

  assertSeriesEqual(chartEma(closes, 20), serverEma(closes, 20), 'EMA20');
  assertSeriesEqual(chartEma(closes, 50), serverEma(closes, 50), 'EMA50');
  assertSeriesEqual(chartEma(closes, 200), serverEma(closes, 200), 'EMA200');
  assertSeriesEqual(chartRsi(closes, 14), serverRsi(closes, 14), 'RSI14');

  const sm = serverMacd(closes, 12, 26, 9);
  const cm = chartMacd(closes, 12, 26, 9);
  assertSeriesEqual(cm.macd, sm.macd, 'MACD line');
  assertSeriesEqual(cm.signal, sm.signal, 'MACD signal');
  assertSeriesEqual(cm.histogram, sm.histogram, 'MACD histogram');

  const sb = serverBb(closes, 20, 2);
  const cb = chartBb(closes, 20, 2);
  assertSeriesEqual(cb.upper, sb.upper, 'BB upper');
  assertSeriesEqual(cb.middle, sb.middle, 'BB middle');
  assertSeriesEqual(cb.lower, sb.lower, 'BB lower');

  const vwap = computeVwapSeries(candles);
  assert.equal(vwap.length, candles.length);
  assert.ok(vwap.every((v) => v !== null && Number.isFinite(v)));
});

test('mergeAndNormalizeCandles deduplicates, prioritizes closed over forming, sorts out-of-order, and caps memory', () => {
  const base = makeCandles(5);
  const formingDuplicate: OhlcvCandle = { ...base[2], close: 999, isClosed: false };
  const malformed: OhlcvCandle = { ...base[0], openTime: base[0].openTime - HOUR_MS, close: -5 };
  const outOfOrderNew: OhlcvCandle = {
    openTime: base[4].openTime + HOUR_MS,
    closeTime: base[4].closeTime + HOUR_MS,
    open: 120,
    high: 121,
    low: 119,
    close: 120.5,
    volume: 500,
    quoteVolume: null,
    isClosed: true,
  };

  const merged = mergeAndNormalizeCandles(
    [base[3], base[1], base[2]],
    [formingDuplicate, malformed, outOfOrderNew, base[0], base[4]],
    4
  );

  // Bounded to 4 newest bars
  assert.equal(merged.length, 4);
  assert.equal(merged[0].openTime, base[2].openTime);
  // Closed bar MUST beat forming duplicate
  assert.equal(merged[0].close, base[2].close);
  assert.equal(merged[0].isClosed, true);
  // Strictly ascending
  for (let i = 1; i < merged.length; i += 1) {
    assert.ok(merged[i].openTime > merged[i - 1].openTime);
  }
});

test('applyLiveTickToCandles updates forming bucket, appends on new interval, never mutates closed candle, ignores stale ticks', () => {
  const closed = makeCandles(3);
  const formingStart = closed[2].openTime + HOUR_MS;
  const forming: OhlcvCandle = {
    openTime: formingStart,
    closeTime: formingStart + HOUR_MS,
    open: 105,
    high: 106,
    low: 104,
    close: 105.5,
    volume: 250,
    quoteVolume: null,
    isClosed: false,
  };

  const makeTick = (price: number, ts: number): StreamTickerTick => ({
    exchange: 'binance',
    canonicalAssetId: 'BTC',
    exchangeSymbol: 'BTCUSDT',
    lastPrice: price,
    bidPrice: price - 0.1,
    askPrice: price + 0.1,
    spreadBps: 1,
    exchangeTimestamp: ts,
    receivedAt: new Date(ts).toISOString(),
    transport: 'WEBSOCKET',
  });

  // 1. Stale tick before latest bar is ignored
  const staleRes = applyLiveTickToCandles([...closed, forming], makeTick(999, closed[1].openTime + 1000), '1h');
  assert.equal(staleRes.candles.length, 4);
  assert.equal(staleRes.candles[3].high, 106);

  // 2. Tick inside forming bucket updates high/close while keeping isClosed = false
  const sameBucket = applyLiveTickToCandles([...closed, forming], makeTick(108, formingStart + 10_000), '1h');
  assert.equal(sameBucket.candles.length, 4);
  assert.equal(sameBucket.candles[3].high, 108);
  assert.equal(sameBucket.candles[3].close, 108);
  assert.equal(sameBucket.candles[3].isClosed, false);
  assert.equal(sameBucket.rolledNewBar, false);

  // 3. Tick in next interval appends new forming bar and leaves prior closed bars intact
  const nextBucket = applyLiveTickToCandles(sameBucket.candles, makeTick(109, formingStart + HOUR_MS + 5_000), '1h');
  assert.equal(nextBucket.candles.length, 5);
  assert.equal(nextBucket.rolledNewBar, true);
  assert.equal(nextBucket.candles[4].openTime, formingStart + HOUR_MS);
  assert.equal(nextBucket.candles[4].isClosed, false);
  assert.equal(nextBucket.candles[2].close, closed[2].close);
});

test('checkSignalChartConsistency discloses exchange/timeframe mismatches without mutating levels', () => {
  const signal = {
    signalId: 'SIG-BTC-1',
    canonicalAssetId: 'BTC',
    preferredExchange: 'okx',
    preferredSymbol: 'BTC-USDT-SWAP',
    timeframe: '15m',
    direction: 'LONG',
    referenceEntry: 100_000,
    stopLossReference: 98_000,
    primaryTargetPrice: 106_000,
    riskRewardRatio: 3,
  } as PublishedResearchSignal;

  const res = checkSignalChartConsistency({
    signal,
    chartExchange: 'binance',
    chartSymbol: 'BTCUSDT',
    chartTimeframe: '1h',
    livePrice: 102_000,
  });

  assert.equal(res.matchesExchange, false);
  assert.equal(res.matchesTimeframe, false);
  assert.equal(res.warnings.length, 2);
  assert.equal(res.unrealizedMovePct, 2);
  // Ensure signal object levels untouched
  assert.equal(signal.referenceEntry, 100_000);
  assert.equal(signal.stopLossReference, 98_000);
});

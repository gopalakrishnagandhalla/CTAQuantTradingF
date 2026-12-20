import assert from 'node:assert/strict';
import test from 'node:test';
import type { OhlcvCandle, ResearchSetupResult, StreamTickerTick } from '../src/types/market.ts';
import {
  computeLiveCandleCheck,
  computeLiveSetupProximity,
  formatCountdown,
} from '../src/utils/liveCandleCheck.ts';

const baseClosed: OhlcvCandle = {
  openTime: 1_700_000_000_000,
  closeTime: 1_700_000_899_999,
  open: 60000,
  high: 60200,
  low: 59900,
  close: 60100,
  volume: 120,
  quoteVolume: 7_212_000,
  isClosed: true,
};

const baseForming: OhlcvCandle = {
  openTime: 1_700_000_900_000,
  closeTime: 1_700_001_799_999,
  open: 60100,
  high: 60150,
  low: 60050,
  close: 60120,
  volume: 30,
  quoteVolume: 1_803_600,
  isClosed: false,
};

test('liveCandleCheck: classifies WS/REST freshness, stale threshold, and snapshot fallback', () => {
  const nowMs = 1_700_001_000_000;
  const freshWsTick: StreamTickerTick = {
    exchange: 'binance',
    canonicalAssetId: 'BTC',
    exchangeSymbol: 'BTCUSDT',
    lastPrice: 60250,
    bidPrice: 60249,
    askPrice: 60251,
    spreadBps: 0.33,
    exchangeTimestamp: nowMs - 200,
    receivedAt: new Date(nowMs - 2000).toISOString(),
    transport: 'WEBSOCKET',
  };

  const live = computeLiveCandleCheck({
    closedCandles: [baseClosed],
    formingCandle: baseForming,
    liveTick: freshWsTick,
    timeframe: '15m',
    nowMs,
  });

  assert.equal(live.feedState, 'LIVE_WS');
  assert.equal(live.livePrice, 60250);
  assert.equal(live.livePriceSource, 'WEBSOCKET');
  assert.equal(live.tickAgeMs, 2000);
  assert.equal(live.barExpired, false);
  assert.ok(live.formingCandle !== null);
  assert.equal(live.formingCandle.close, 60250);
  assert.equal(live.formingCandle.high, 60250);
  assert.equal(live.formingCandle.low, 60050);
  // Original forming candle and closed candle remain unmutated
  assert.equal(baseForming.close, 60120);
  assert.equal(baseClosed.close, 60100);
  // Delta vs last closed close (60100)
  assert.equal(live.deltaFromClose, 150);
  assert.equal(Number(live.deltaFromClosePct?.toFixed(4)), Number(((150 / 60100) * 100).toFixed(4)));

  // Stale WS tick (> 15s)
  const stale = computeLiveCandleCheck({
    closedCandles: [baseClosed],
    formingCandle: baseForming,
    liveTick: { ...freshWsTick, receivedAt: new Date(nowMs - 25_000).toISOString() },
    timeframe: '15m',
    nowMs,
  });
  assert.equal(stale.feedState, 'STALE');

  // Fresh REST fallback tick (20s <= 30s)
  const rest = computeLiveCandleCheck({
    closedCandles: [baseClosed],
    formingCandle: null,
    liveTick: { ...freshWsTick, transport: 'REST_FALLBACK', receivedAt: new Date(nowMs - 20_000).toISOString() },
    timeframe: '15m',
    nowMs,
  });
  assert.equal(rest.feedState, 'LIVE_REST');
  assert.equal(rest.formingCandle, null); // never fabricates forming bar when exchange didn't provide one

  // Snapshot only (no live tick)
  const snap = computeLiveCandleCheck({
    closedCandles: [baseClosed],
    timeframe: '15m',
    nowMs: baseClosed.closeTime + 900_005,
  });
  assert.equal(snap.feedState, 'SNAPSHOT');
  assert.equal(snap.barExpired, true);
  assert.equal(snap.countdownMs, 0);
});

test('liveCandleCheck: computes LONG and SHORT setup proximity breach/reach accurately', () => {
  const longSetup: ResearchSetupResult = {
    exists: true,
    validGeometry: true,
    status: 'PASS',
    geometryStatus: 'PASS',
    riskRewardStatus: 'PASS',
    direction: 'LONG',
    referenceEntry: 60000,
    invalidationPrice: 59000,
    stopLossReference: 59000,
    targetReference: 62000,
    riskDistance: 1000,
    rewardDistance: 2000,
    riskRewardRatio: 2,
    configuredRiskReward: 2,
    atrDistance: 2,
    rationale: [],
    invalidationConditions: [],
    rejectionReasons: [],
  };

  const breachedLong = computeLiveSetupProximity(58950, longSetup);
  assert.equal(breachedLong?.stopBreached, true);
  assert.equal(breachedLong?.targetReached, false);

  const reachedLong = computeLiveSetupProximity(62100, longSetup);
  assert.equal(reachedLong?.stopBreached, false);
  assert.equal(reachedLong?.targetReached, true);

  const shortSetup: ResearchSetupResult = {
    ...longSetup,
    direction: 'SHORT',
    stopLossReference: 61000,
    targetReference: 58000,
  };
  assert.equal(computeLiveSetupProximity(61050, shortSetup)?.stopBreached, true);
  assert.equal(computeLiveSetupProximity(57900, shortSetup)?.targetReached, true);
});

test('formatCountdown renders MM:SS, HH:MM:SS, and day formats cleanly', () => {
  assert.equal(formatCountdown(null), '—');
  assert.equal(formatCountdown(0), '00:00');
  assert.equal(formatCountdown(65_000), '01:05');
  assert.equal(formatCountdown(3_723_000), '01:02:03');
  assert.equal(formatCountdown(90_061_000), '1d 01:01:01');
});

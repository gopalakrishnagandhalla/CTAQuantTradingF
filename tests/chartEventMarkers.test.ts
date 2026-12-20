import assert from 'node:assert/strict';
import test from 'node:test';
import type { OhlcvCandle } from '../src/types/market.ts';
import { detectChartEventMarkers } from '../src/utils/chartEventMarkers.ts';

function makeFlatCandles(count: number, startClose = 100, range = 2, volume = 50): OhlcvCandle[] {
  const baseTs = 1_700_000_000_000;
  const out: OhlcvCandle[] = [];
  for (let i = 0; i < count; i++) {
    const close = startClose + (i % 2 === 0 ? 0.2 : -0.2);
    out.push({
      openTime: baseTs + i * 900_000,
      closeTime: baseTs + (i + 1) * 900_000 - 1,
      open: close - 0.1,
      high: close + range / 2,
      low: close - range / 2,
      close,
      volume,
      quoteVolume: volume * close,
      isClosed: true,
    });
  }
  return out;
}

test('detectChartEventMarkers: identifies VOL_EXPANSION, VOL_SHOCK, VOL_SPIKE_HIGH, and VOL_SPIKE_EXTREME with zero look-ahead', () => {
  const candles = makeFlatCandles(35, 100, 2, 100);

  // Bar 22: volatility expansion (~2.0x ATR) + high volume spike (2.4x)
  candles[22] = {
    ...candles[22],
    open: 100,
    high: 102.2,
    low: 98.0,
    close: 100.2,
    volume: 240,
  };

  // Bar 28: volatility shock (~3.5x ATR) + extreme volume spike (3.6x)
  candles[28] = {
    ...candles[28],
    open: 100,
    high: 105.0,
    low: 97.5,
    close: 100.2,
    volume: 360,
  };

  const result = detectChartEventMarkers(candles);

  const vol22 = result.byIndexVolatility.get(22);
  assert.equal(vol22?.kind, 'VOL_EXPANSION');
  assert.equal(vol22?.isProvisional, false);
  // Prior baseline ATR should stay close to ~2.0, NOT inflated by bar 22 itself
  assert.ok(vol22 && vol22.baselineAtr < 2.25);

  const vol28 = result.byIndexVolatility.get(28);
  assert.equal(vol28?.kind, 'VOL_SHOCK');
  assert.ok(vol28 && vol28.trAtrRatio >= 2.5);

  const spk22 = result.byIndexVolume.get(22);
  assert.equal(spk22?.kind, 'VOL_SPIKE_HIGH');
  assert.ok(spk22 && spk22.relativeVolume >= 2.0 && spk22.relativeVolume < 3.0);

  const spk28 = result.byIndexVolume.get(28);
  assert.equal(spk28?.kind, 'VOL_SPIKE_EXTREME');
  assert.ok(spk28 && spk28.relativeVolume >= 3.0);

  assert.ok(result.upperVolThresholdPrice !== null && result.lowerVolThresholdPrice !== null);
  assert.ok(result.volumeSpikeThreshold !== null && result.volumeSpikeThreshold > 180);
  assert.equal(result.shockCount, 1);
  assert.equal(result.expansionCount, 1);
  assert.equal(result.highSpikeCount, 1);
  assert.equal(result.extremeSpikeCount, 1);
});

test('detectChartEventMarkers: marks forming candle breaches as provisional and handles squeeze onset', () => {
  const candles = makeFlatCandles(55, 100, 4, 80);
  // Compress bars 38..53 into a tight range to trigger a squeeze onset
  for (let i = 38; i <= 53; i++) {
    candles[i] = {
      ...candles[i],
      open: 100,
      high: 100.3,
      low: 99.7,
      close: 100,
      volume: 60,
    };
  }
  // Bar 54: forming live breakout bar breaching ATR & volume
  candles[54] = {
    ...candles[54],
    open: 100,
    high: 104,
    low: 99.8,
    close: 103.5,
    volume: 250,
    isClosed: false,
  };

  const result = detectChartEventMarkers(candles);
  assert.ok(result.squeezeCount >= 1, 'Expected at least one VOL_SQUEEZE marker after tight contraction');
  const formingVol = result.byIndexVolatility.get(54);
  assert.ok(formingVol && formingVol.isProvisional === true);
  const formingSpk = result.byIndexVolume.get(54);
  assert.ok(formingSpk && formingSpk.isProvisional === true);
});

test('detectChartEventMarkers: handles short and zero-volume candle arrays safely', () => {
  const short = makeFlatCandles(4, 50, 1, 0);
  const result = detectChartEventMarkers(short);
  assert.equal(result.volatilityMarkers.length, 0);
  assert.equal(result.volumeSpikes.length, 0);
  assert.equal(result.currentAvgVolume, null);
  assert.equal(result.volumeSpikeThreshold, null);
});

test('detectChartEventMarkers: detects ±2σ and ±3σ return standard deviation expansions with zero look-ahead', () => {
  const candles = makeFlatCandles(40, 100, 1.5, 100);
  // Prior bars alternate ±0.4% returns -> sample stdDev ≈ 0.41%, mean ≈ 0%
  for (let i = 0; i < 40; i++) {
    const close = i % 2 === 0 ? 100.2 : 99.8;
    candles[i] = {
      ...candles[i],
      open: 100,
      high: close + 0.3,
      low: close - 0.3,
      close,
    };
  }

  // Bar 25: ~+1.0% return -> ~+2.4σ (STDDEV_EXPANSION_2SIG UP)
  candles[25] = {
    ...candles[25],
    open: 100.2,
    high: 101.4,
    low: 100.1,
    close: 101.2,
  };
  // Bar 26: return back to 100.2 (~-1.0%) — keep smooth step at 101.0 to avoid confounding bar 32
  for (let i = 26; i < 40; i++) {
    const close = i % 2 === 0 ? 101.2 : 100.8;
    candles[i] = {
      ...candles[i],
      open: 101,
      high: close + 0.3,
      low: close - 0.3,
      close,
    };
  }
  // Bar 34: sharp -2.5% drop (~-5σ) -> STDDEV_EXPANSION_3SIG DOWN
  candles[34] = {
    ...candles[34],
    open: 100.8,
    high: 100.9,
    low: 98.1,
    close: 98.3,
    isClosed: false,
  };

  const result = detectChartEventMarkers(candles);
  const sd25 = result.byIndexStdDev.get(25);
  assert.equal(sd25?.kind, 'STDDEV_EXPANSION_2SIG');
  assert.equal(sd25?.direction, 'UP');
  assert.equal(sd25?.isProvisional, false);
  assert.ok(sd25 && sd25.zScore >= 2.0 && sd25.zScore < 3.0);

  const sd34 = result.byIndexStdDev.get(34);
  assert.equal(sd34?.kind, 'STDDEV_EXPANSION_3SIG');
  assert.equal(sd34?.direction, 'DOWN');
  assert.equal(sd34?.isProvisional, true);
  assert.ok(sd34 && sd34.zScore <= -3.0);

  assert.ok(result.upper2SigmaPrice !== null && result.lower2SigmaPrice !== null);
  assert.ok(result.upper3SigmaPrice !== null && result.lower3SigmaPrice !== null);
  assert.ok(result.upper3SigmaPrice > result.upper2SigmaPrice);
  assert.ok(result.lower3SigmaPrice < result.lower2SigmaPrice);
});

test('detectChartEventMarkers: ignores degenerate zero-variance flat returns safely', () => {
  const flat = makeFlatCandles(30, 100, 1, 50).map((c) => ({ ...c, close: 100, open: 100 }));
  const result = detectChartEventMarkers(flat);
  assert.equal(result.stdDevMarkers.length, 0);
  assert.equal(result.currentReturnStdDevPct, null);
  assert.equal(result.upper2SigmaPrice, null);
  assert.equal(result.lower2SigmaPrice, null);
});


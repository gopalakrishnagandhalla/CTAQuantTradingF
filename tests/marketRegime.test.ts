import assert from 'node:assert/strict';
import test from 'node:test';
import { runTechnicalAnalysis } from '../server/engines/indicators.ts';
import { evaluateMarketRegime, isDirectionAllowedInRegime } from '../server/engines/marketRegime.ts';
import { analyzeMarketStructure } from '../server/engines/structure.ts';
import { TIMEFRAME_MS, type OhlcvCandle } from '../src/types/market.ts';

function buildCandles(
  count: number,
  nowMs: number,
  mode: 'BULL_TREND' | 'BEAR_TREND' | 'SIDEWAYS' | 'HIGH_VOL' | 'LOW_VOL'
): OhlcvCandle[] {
  const stepMs = TIMEFRAME_MS['1h'];
  const start = nowMs - count * stepMs;
  const candles: OhlcvCandle[] = [];
  let price = mode === 'BEAR_TREND' ? 400 : 100;

  for (let i = 0; i < count; i += 1) {
    const open = price;
    let delta = 0;
    let wick = 0.25;

    if (mode === 'BULL_TREND') {
      const wave = i % 10;
      delta = wave < 7 ? 1.6 : -0.6;
      wick = 0.35;
    } else if (mode === 'BEAR_TREND') {
      const wave = i % 10;
      delta = wave < 7 ? -1.6 : 0.6;
      wick = 0.35;
    } else if (mode === 'SIDEWAYS') {
      // Mean-reverting sine-like box between ~98.5 and ~101.5
      delta = Math.sin(i * 0.65) * 0.9;
      wick = 0.25;
    } else if (mode === 'HIGH_VOL') {
      // Quiet base for percentile baseline then extreme expansion at the end
      const lateSpike = i >= count - 12;
      delta = lateSpike ? (i % 2 === 0 ? 7.5 : -6.8) : (i % 2 === 0 ? 0.35 : -0.32);
      wick = lateSpike ? 4.5 : 0.2;
    } else if (mode === 'LOW_VOL') {
      // Non-directional volatile early baseline then ultra-tight squeeze over last 40 bars
      const early = i < count - 40;
      delta = early ? (i % 2 === 0 ? 1.8 : -1.8) : (i % 2 === 0 ? 0.04 : -0.04);
      wick = early ? 1.2 : 0.03;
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
      volume: mode === 'HIGH_VOL' && i >= count - 12 ? 5000 : 1000,
      quoteVolume: 1000 * close,
      isClosed: true,
    });
    price = close;
  }

  return candles;
}

test('Phase 2 Market Regime: detects STRONG_BULLISH_TREND and permits LONG only', () => {
  const nowMs = Date.UTC(2026, 6, 10, 12, 0, 0);
  const candles = buildCandles(160, nowMs, 'BULL_TREND');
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
  const candles = buildCandles(160, nowMs, 'BEAR_TREND');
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
    closedCandles: buildCandles(160, nowMs, 'SIDEWAYS'),
    timeframe: '1h',
    nowMs,
  });
  assert.ok(['SIDEWAYS_RANGE', 'TRANSITION_UNCERTAIN'].includes(sideways.regime));
  assert.equal(sideways.directionalSuitable, false);
  assert.deepEqual(sideways.allowedDirections, []);

  const highVol = evaluateMarketRegime({
    closedCandles: buildCandles(160, nowMs, 'HIGH_VOL'),
    timeframe: '1h',
    nowMs,
  });
  assert.equal(highVol.regime, 'HIGH_VOLATILITY');
  assert.equal(highVol.directionalSuitable, false);
  assert.deepEqual(highVol.allowedDirections, []);

  const lowVol = evaluateMarketRegime({
    closedCandles: buildCandles(160, nowMs, 'LOW_VOL'),
    timeframe: '1h',
    nowMs,
  });
  assert.equal(lowVol.regime, 'LOW_VOLATILITY');
  assert.equal(lowVol.directionalSuitable, false);
  assert.deepEqual(lowVol.allowedDirections, []);
});

test('Phase 2 Market Regime: fails closed on insufficient or stale candle data', () => {
  const nowMs = Date.UTC(2026, 6, 10, 12, 0, 0);
  const shortCandles = buildCandles(30, nowMs, 'BULL_TREND');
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

  // Stale candles (8h old for 1h timeframe)
  const staleCandles = buildCandles(120, nowMs - 8 * TIMEFRAME_MS['1h'], 'BULL_TREND');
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

import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateConfluence } from '../server/engines/confluence.ts';
import { validateMarketDataQuality } from '../server/engines/dataQuality.ts';
import {
  computeAdxSeries,
  computeAtrSeries,
  computeBollingerBands,
  computeEmaSeries,
  computeMacdSeries,
  computeRsiSeries,
  runTechnicalAnalysis,
} from '../server/engines/indicators.ts';
import { analyzeMarketStructure } from '../server/engines/structure.ts';
import { TIMEFRAME_MS, type OhlcvCandle } from '../src/types/market.ts';

const HOUR_MS = TIMEFRAME_MS['1h'];

function buildCandle(
  openTime: number,
  open: number,
  high: number,
  low: number,
  close: number,
  volume = 100,
  isClosed = true
): OhlcvCandle {
  return {
    openTime,
    closeTime: openTime + HOUR_MS,
    open,
    high,
    low,
    close,
    volume,
    quoteVolume: volume * close,
    isClosed,
  };
}

function makeClosedSeries(closes: number[], opts?: { spread?: number; volumeFn?: (i: number) => number; nowMs?: number }): {
  candles: OhlcvCandle[];
  nowMs: number;
} {
  const spread = opts?.spread ?? 2;
  const nowMs = opts?.nowMs ?? Date.UTC(2026, 5, 1, 12, 0, 0);
  const startOpen = nowMs - closes.length * HOUR_MS;
  const candles = closes.map((c, i) => {
    const prev = i > 0 ? closes[i - 1] : c;
    const open = prev;
    const high = Math.max(open, c) + spread / 2;
    const low = Math.min(open, c) - spread / 2;
    const vol = opts?.volumeFn ? opts.volumeFn(i) : 100;
    return buildCandle(startOpen + i * HOUR_MS, open, high, low, c, vol, true);
  });
  return { candles, nowMs };
}

test('Phase 3 Data Quality: completed-candle selection, >= 60 closed minimum, gap, duplicate, stale, and future-candle rejection', () => {
  const { candles: valid60, nowMs } = makeClosedSeries(Array.from({ length: 60 }, (_, i) => 100 + i * 0.5));
  const passRes = validateMarketDataQuality(valid60, { timeframe: '1h', nowMs });
  assert.equal(passRes.report.passed, true);
  assert.equal(passRes.validClosedCandles.length, 60);

  // 59 closed candles must fail closed (< 60 minimum)
  const shortRes = validateMarketDataQuality(valid60.slice(0, 59), { timeframe: '1h', nowMs });
  assert.equal(shortRes.report.passed, false);
  assert.ok(shortRes.report.blockingReasons.some((r) => r.includes('Insufficient closed candles')));

  // Incomplete / forming candle is excluded and does NOT alter valid closed output
  const withForming = [
    ...valid60,
    buildCandle(nowMs, 130, 145, 125, 144, 5000, false),
  ];
  const formingRes = validateMarketDataQuality(withForming, { timeframe: '1h', nowMs: nowMs + 600_000 });
  assert.equal(formingRes.report.passed, true);
  assert.equal(formingRes.report.formingCandlesExcluded, 1);
  assert.equal(formingRes.validClosedCandles.length, 60);
  assert.deepEqual(
    runTechnicalAnalysis(formingRes.validClosedCandles)?.trend.ema20,
    runTechnicalAnalysis(passRes.validClosedCandles)?.trend.ema20
  );

  // Future-dated candle must be blocked explicitly (never use future data)
  const withFuture = [
    ...valid60,
    buildCandle(nowMs + 3 * HOUR_MS, 130, 132, 129, 131, 100, true),
  ];
  const futureRes = validateMarketDataQuality(withFuture, { timeframe: '1h', nowMs });
  assert.equal(futureRes.report.passed, false);
  assert.ok(futureRes.report.blockingReasons.some((r) => r.includes('future-dated')));

  // Candle-gap detection (remove candle #30 -> 1 missing 1h interval)
  const withGap = [...valid60.slice(0, 30), ...valid60.slice(31)];
  const gapRes = validateMarketDataQuality(withGap, { timeframe: '1h', nowMs });
  assert.equal(gapRes.report.passed, false);
  assert.equal(gapRes.report.missingIntervalsCount, 1);

  // Duplicate timestamp detection
  const withDup = [...valid60, { ...valid60[40] }];
  const dupRes = validateMarketDataQuality(withDup, { timeframe: '1h', nowMs });
  assert.equal(dupRes.report.passed, false);
  assert.equal(dupRes.report.duplicateTimestampsCount, 1);

  // Stale data detection (evaluate 5 hours after latest closed candle on 1h timeframe)
  const staleRes = validateMarketDataQuality(valid60, { timeframe: '1h', nowMs: nowMs + 5 * HOUR_MS });
  assert.equal(staleRes.report.passed, false);
  assert.ok(staleRes.report.blockingReasons.some((r) => r.includes('stale')));
});

test('Phase 3 Technical Indicators: EMA 20/50/200, EMA slope, RSI 14, MACD, ATR 14, Bollinger Bands, ADX/DI, Relative Volume on known datasets', () => {
  // 1. Constant series of 210 bars at close=100, range=4 (high=102, low=98)
  const flatCloses = Array.from({ length: 210 }, () => 100);
  const { candles: flatCandles } = makeClosedSeries(flatCloses, { spread: 4 });
  const flatTech = runTechnicalAnalysis(flatCandles)!;
  assert.ok(flatTech);
  assert.ok(Math.abs((flatTech.trend.ema20 ?? 0) - 100) < 1e-9);
  assert.ok(Math.abs((flatTech.trend.ema50 ?? 0) - 100) < 1e-9);
  assert.ok(Math.abs((flatTech.trend.ema200 ?? 0) - 100) < 1e-9);
  assert.equal(flatTech.trend.ema20SlopePct, 0);
  assert.equal(flatTech.trend.ema50SlopePct, 0);
  assert.ok(Math.abs((flatTech.momentum.macd ?? 1)) < 1e-9);
  assert.ok(Math.abs((flatTech.volatility.atr14 ?? 0) - 4) < 1e-9);
  assert.ok(Math.abs((flatTech.volatility.bbUpper ?? 0) - 100) < 1e-9);
  assert.ok(Math.abs((flatTech.volatility.bbMiddle ?? 0) - 100) < 1e-9);
  assert.ok(Math.abs((flatTech.volatility.bbLower ?? 0) - 100) < 1e-9);
  assert.equal(flatTech.volatility.bbWidthPct, 0);

  // 2. Known alternating series [98, 102, 98, 102, ...] -> exact BB(20,2): mean=100, stdDev=2, upper=104, lower=96
  const altCloses = Array.from({ length: 30 }, (_, i) => (i % 2 === 0 ? 98 : 102));
  const bb = computeBollingerBands(altCloses, 20, 2);
  assert.ok(Math.abs((bb.middle[29] ?? 0) - 100) < 1e-9);
  assert.ok(Math.abs((bb.upper[29] ?? 0) - 104) < 1e-9);
  assert.ok(Math.abs((bb.lower[29] ?? 0) - 96) < 1e-9);

  // 3. Strictly rising 220-bar linear uptrend + final bar volume expansion (2x baseline)
  const risingCloses = Array.from({ length: 220 }, (_, i) => 100 + i * 1.25);
  const { candles: upCandles } = makeClosedSeries(risingCloses, {
    spread: 1.5,
    volumeFn: (i) => (i === 219 ? 200 : 100),
  });
  const upTech = runTechnicalAnalysis(upCandles)!;
  assert.equal(upTech.trend.directionalBias, 'BULLISH');
  assert.ok((upTech.trend.ema20 ?? 0) > (upTech.trend.ema50 ?? 0));
  assert.ok((upTech.trend.ema50 ?? 0) > (upTech.trend.ema200 ?? 0));
  assert.ok((upTech.trend.ema20SlopePct ?? 0) > 0);
  assert.ok((upTech.trend.ema50SlopePct ?? 0) > 0);
  assert.equal(upTech.momentum.rsi14, 100);
  assert.ok((upTech.momentum.macd ?? 0) > 0);
  assert.ok((upTech.momentum.adx14 ?? 0) > 50);
  assert.ok((upTech.momentum.plusDi14 ?? 0) > (upTech.momentum.minusDi14 ?? 0));
  // Last 20 volumes: 19*100 + 200 = 2100 -> SMA20 = 105 -> relVol = 200/105 ≈ 1.90476
  assert.ok(Math.abs((upTech.volume.sma20Volume ?? 0) - 105) < 1e-9);
  assert.ok(Math.abs((upTech.volume.relativeVolume ?? 0) - 200 / 105) < 1e-6);
  assert.equal(upTech.volume.state, 'EXPANSION');

  // 4. Strictly falling series -> RSI 0, negative MACD, -DI > +DI, negative EMA slope
  const fallingCloses = Array.from({ length: 90 }, (_, i) => 500 - i * 2);
  const { candles: downCandles } = makeClosedSeries(fallingCloses, {
    spread: 1,
    volumeFn: (i) => (i === 89 ? 50 : 100),
  });
  const downTech = runTechnicalAnalysis(downCandles)!;
  assert.equal(downTech.trend.directionalBias, 'BEARISH');
  assert.equal(downTech.trend.ema200, null); // < 200 candles -> never invented
  assert.equal(downTech.momentum.rsi14, 0);
  assert.ok((downTech.momentum.macd ?? 0) < 0);
  assert.ok((downTech.momentum.minusDi14 ?? 0) > (downTech.momentum.plusDi14 ?? 0));
  assert.equal(downTech.volume.state, 'CONTRACTION');

  // Direct math check on standalone exported series functions
  assert.equal(computeEmaSeries([10, 20, 30], 3)[2], 20);
  assert.equal(computeRsiSeries(Array.from({ length: 20 }, (_, i) => 50 + i), 14)[19], 100);
  assert.ok((computeMacdSeries(risingCloses).macd[219] ?? 0) > 0);
  assert.ok(Math.abs((computeAtrSeries(flatCandles, 14)[20] ?? 0) - 4) < 1e-9);
  assert.ok((computeAdxSeries(upCandles, 14).adx[50] ?? 0) > 50);
});

test('Phase 3 Market Structure: Swing HH/HL/LH/LL, BOS & CHOCH, Equal Highs/Lows, Sweeps, S/R, and Full FVG Lifecycle', () => {
  const baseTime = Date.UTC(2026, 5, 1, 0, 0, 0);
  // Construct deterministic wave dataset with:
  // 1) Bullish swing sequence (HL -> HH -> BOS) followed by equal highs around 120.0
  // 2) Liquidity sweep wick above 120.0 closing back below 120.0
  // 3) Bearish breakdown closing below prior swing low (CHOCH)
  const profile: Array<[number, number, number, number]> = [
    // [open, high, low, close]
    [100, 101, 99, 100],
    [100, 102, 100, 101],
    [101, 104, 101, 103],
    [103, 108, 103, 107],
    [107, 110, 106, 109], // idx 4: Swing High #1 = 110
    [109, 109, 105, 106],
    [106, 107, 104, 105],
    [105, 105, 102, 103],
    [103, 104, 101, 102], // idx 8: Swing Low #1 = 101
    [102, 106, 102, 105],
    [105, 109, 105, 108],
    [108, 113, 108, 112], // Bullish BOS above 110!
    [112, 116, 112, 115],
    [115, 120.0, 115, 119], // idx 13: Swing High #2 = 120.0 (HH)
    [119, 119, 115, 116],
    [116, 116, 113, 114],
    [114, 114, 110, 111],
    [111, 112, 109, 110], // idx 17: Swing Low #2 = 109 (HL)
    [110, 114, 110, 113],
    [113, 117, 113, 116],
    [116, 120.1, 116, 118.5], // idx 20: Swing High #3 = 120.1 (Equal High within 0.15% of 120.0!)
    [118.5, 118.5, 115, 116],
    [116, 116, 113, 114],
    [114, 115, 111, 112],
    [112, 120.8, 111.5, 118], // idx 24: Liquidity Sweep above 120.1 (high 120.8, close 118 < 120.1)
    [118, 118, 112, 113],
    [113, 113, 107, 108], // idx 26: Bearish CHOCH closing below swing low 109!
    [108, 109, 105, 106],
    [106, 107, 104, 105],
  ];

  const waveCandles = profile.map(([o, h, l, c], idx) =>
    buildCandle(baseTime + idx * HOUR_MS, o, h, l, c, 150, true)
  );
  const structure = analyzeMarketStructure(waveCandles, 3);

  // Swings (HH / HL)
  assert.ok(structure.swingPoints.some((s) => s.type === 'HIGH' && s.label === 'HH'));
  assert.ok(structure.swingPoints.some((s) => s.type === 'LOW' && s.label === 'HL'));

  // BOS + CHOCH events
  assert.ok(structure.events.some((e) => e.type === 'BOS' && e.direction === 'BULLISH'));
  assert.ok(structure.events.some((e) => e.type === 'CHOCH' && e.direction === 'BEARISH'));

  // Equal Highs, Liquidity Sweep High, Support & Resistance Zones
  assert.ok(structure.liquidityObservations.some((o) => o.type === 'EQUAL_HIGHS'));
  assert.ok(structure.liquidityObservations.some((o) => o.type === 'POSSIBLE_SWEEP_HIGH'));
  assert.ok(structure.liquidityObservations.some((o) => o.type === 'SUPPORT_ZONE'));
  assert.ok(structure.liquidityObservations.some((o) => o.type === 'RESISTANCE_ZONE'));

  // Deterministic Fair Value Gap Lifecycle test (UNMITIGATED -> PARTIALLY_FILLED -> MITIGATED -> INVALIDATED)
  const makeBullFvgBase = (): OhlcvCandle[] => [
    buildCandle(baseTime, 100, 102, 99, 101), // c0: high=102
    buildCandle(baseTime + HOUR_MS, 101, 110, 101, 109), // c1: impulse
    buildCandle(baseTime + 2 * HOUR_MS, 109, 112, 106, 111), // c2: low=106 -> Bullish FVG [102, 106]
  ];

  // Unmitigated (subsequent bar stays above 106)
  const fvgUnmit = analyzeMarketStructure([
    ...makeBullFvgBase(),
    buildCandle(baseTime + 3 * HOUR_MS, 111, 114, 107, 113),
  ]).fairValueGaps[0];
  assert.equal(fvgUnmit.status, 'UNMITIGATED');
  assert.equal(fvgUnmit.fillPct, 0);

  // Partially filled (low dips to 104 -> 50% of [102, 106] filled)
  const fvgPartial = analyzeMarketStructure([
    ...makeBullFvgBase(),
    buildCandle(baseTime + 3 * HOUR_MS, 111, 112, 104, 109),
  ]).fairValueGaps[0];
  assert.equal(fvgPartial.status, 'PARTIALLY_FILLED');
  assert.equal(fvgPartial.fillPct, 50);

  // Mitigated (wick touches 102, closes back inside at 105)
  const fvgMit = analyzeMarketStructure([
    ...makeBullFvgBase(),
    buildCandle(baseTime + 3 * HOUR_MS, 111, 111, 102, 105),
  ]).fairValueGaps[0];
  assert.equal(fvgMit.status, 'MITIGATED');
  assert.equal(fvgMit.fillPct, 100);
  assert.equal(fvgMit.mitigated, true);

  // Invalidated (bar closes strictly below gapLow=102 at 100)
  const fvgInv = analyzeMarketStructure([
    ...makeBullFvgBase(),
    buildCandle(baseTime + 3 * HOUR_MS, 111, 111, 99, 100),
  ]).fairValueGaps[0];
  assert.equal(fvgInv.status, 'INVALIDATED');
  assert.equal(fvgInv.invalidatedAtIndex, 3);
});

test('Phase 3 Six-Factor Confluence Matrix: evaluates all 6 factors transparently without probability claims', () => {
  // Build oscillating uptrend with volume expansion on the final closed bar
  const closes: number[] = [];
  for (let i = 0; i < 120; i += 1) {
    const cycle = i % 10;
    const base = 100 + Math.floor(i / 10) * 6;
    const offset = cycle < 7 ? cycle * 1.1 : (6 - (cycle - 6) * 1.0);
    closes.push(base + offset);
  }
  const { candles } = makeClosedSeries(closes, {
    spread: 1.5,
    volumeFn: (i) => (i === 119 ? 220 : 100),
  });
  const lastBar = candles[119];
  candles[119] = {
    ...lastBar,
    open: lastBar.close - 1.2,
    low: lastBar.close - 1.3,
    high: lastBar.close + 0.1,
    close: lastBar.close,
  };

  const tech = runTechnicalAnalysis(candles)!;
  const struct = analyzeMarketStructure(candles);
  const conf = evaluateConfluence(tech, struct, 'LONG', undefined, candles);

  assert.equal(conf.factors.length, 6);
  assert.deepEqual(
    conf.factors.map((f) => f.id),
    ['trend', 'swing_structure', 'rsi', 'macd', 'adx_direction', 'relative_volume']
  );
  assert.equal(conf.availableFactors, 6);
  assert.ok(conf.alignedFactors >= 4);
  assert.match(conf.note, /NOT a probability/);

  // Opposite candidate direction must surface conflicts cleanly
  const shortConf = evaluateConfluence(tech, struct, 'SHORT', undefined, candles);
  assert.ok(shortConf.conflictingFactors >= 3);
  assert.equal(shortConf.status, 'CONFLICTING');
});

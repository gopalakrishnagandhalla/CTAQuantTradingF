import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setRsiPath } from './rsiFixture.ts';
import { evaluateConfluence } from '../server/engines/confluence.ts';
import { runTechnicalAnalysis } from '../server/engines/indicators.ts';
import { evaluateMtfConfirmation } from '../server/engines/mtf.ts';
import { evaluateSignalStrategy } from '../server/engines/signalStrategy.ts';
import { analyzeMarketStructure } from '../server/engines/structure.ts';
import {
  computeAutoSignalConfigHash,
  DEFAULT_AUTO_SIGNAL_CONFIG,
  loadAutoSignalConfig,
  resetAutoSignalConfig,
  saveAutoSignalConfig,
  setSignalConfigDataDirForTests,
  validateAutoSignalConfig,
} from '../server/storage/signalConfigStore.ts';
import {
  TIMEFRAME_MS,
  type AutoSignalConfig,
  type OhlcvCandle,
  type Timeframe,
} from '../src/types/market.ts';

/**
 * SYNTHETIC TEST FIXTURE BUILDER (NOT LIVE MARKET DATA).
 * Builds deterministic closed candles with realistic cyclical waves so EMA alignment,
 * RSI momentum (within non-overextended bands), MACD, ADX/+DI/-DI, BOS swing structure,
 * and optional breakout/breakdown retest candles can be verified reproducibly.
 */
function buildSyntheticTrendCandles(params: {
  count: number;
  timeframe: Timeframe;
  direction: 'UP' | 'DOWN';
  nowMs: number;
  withRetest?: boolean;
  finalRelativeVolumeMultiplier?: number;
}): OhlcvCandle[] {
  const {
    count,
    timeframe,
    direction,
    nowMs,
    withRetest = true,
    finalRelativeVolumeMultiplier = 1.6,
  } = params;
  const tfMs = TIMEFRAME_MS[timeframe];
  const lastClosedOpen = nowMs - 15_000 - tfMs;
  const start = lastClosedOpen - (count - 1) * tfMs;
  const candles: OhlcvCandle[] = [];
  const sign = direction === 'UP' ? 1 : -1;
  let price = direction === 'UP' ? 100 : 300;

  // Pattern of 10-bar impulses (6 trend bars + 4 healthy pullback bars) keeps RSI ~56-64 (UP) or ~36-44 (DOWN)
  // while maintaining clear HH/HL (or LL/LH) swings, EMA20 vs EMA50 separation, positive ADX, and MACD alignment.
  const mainCount = withRetest ? count - 3 : count;
  for (let i = 0; i < mainCount; i += 1) {
    const openTime = start + i * tfMs;
    const closeTime = openTime + tfMs;
    const phase = i % 10;
    const step = phase < 6 ? 1.15 * sign : -0.95 * sign;
    const open = price;
    const close = Math.max(10, price + step);
    const high = Math.max(open, close) + 0.45;
    const low = Math.max(5, Math.min(open, close) - 0.45);
    const isLast = !withRetest && i === mainCount - 1;
    const volume = isLast ? 1000 * finalRelativeVolumeMultiplier : 1000;

    candles.push({
      openTime,
      closeTime,
      open,
      high,
      low,
      close,
      volume,
      quoteVolume: volume * close,
      isClosed: true,
    });
    price = close;
  }

  if (withRetest) {
    // Inspect structure up to mainCount to locate the exact recent swing level to break and retest
    const interimStruct = analyzeMarketStructure(candles);
    const refLevel =
      direction === 'UP'
        ? (interimStruct.recentSwingHigh?.price ?? price + 1.5)
        : (interimStruct.recentSwingLow?.price ?? price - 1.5);

    const baseIdx = mainCount;
    // Bar 1 (Breakout/Breakdown bar closing decisively beyond swing level)
    const b1Open = price;
    const b1Close = direction === 'UP' ? Math.max(price + 1.2, refLevel + 1.1) : Math.min(price - 1.2, refLevel - 1.1);
    candles.push({
      openTime: start + baseIdx * tfMs,
      closeTime: start + (baseIdx + 1) * tfMs,
      open: b1Open,
      high: Math.max(b1Open, b1Close) + 0.35,
      low: Math.min(b1Open, b1Close) - 0.35,
      close: b1Close,
      volume: 1350,
      quoteVolume: 1350 * b1Close,
      isClosed: true,
    });

    // Bar 2 (Retest + Reclaim / Rejection bar dipping into broken level and closing back in trend direction)
    const b2Open = b1Close;
    const b2Close = direction === 'UP' ? refLevel + 0.9 : refLevel - 0.9;
    const b2Low = direction === 'UP' ? refLevel - 0.15 : Math.min(b2Open, b2Close) - 0.35;
    const b2High = direction === 'UP' ? Math.max(b2Open, b2Close) + 0.35 : refLevel + 0.15;
    candles.push({
      openTime: start + (baseIdx + 1) * tfMs,
      closeTime: start + (baseIdx + 2) * tfMs,
      open: b2Open,
      high: b2High,
      low: b2Low,
      close: b2Close,
      volume: 1250,
      quoteVolume: 1250 * b2Close,
      isClosed: true,
    });

    // Bar 3 (Continuation close with configured relative volume)
    const b3Open = b2Close;
    const b3Close = direction === 'UP' ? b2Close + 0.85 : b2Close - 0.85;
    const b3Vol = 1000 * finalRelativeVolumeMultiplier;
    candles.push({
      openTime: start + (baseIdx + 2) * tfMs,
      closeTime: start + (baseIdx + 3) * tfMs,
      open: b3Open,
      high: Math.max(b3Open, b3Close) + 0.35,
      low: Math.min(b3Open, b3Close) - 0.35,
      close: b3Close,
      volume: b3Vol,
      quoteVolume: b3Vol * b3Close,
      isClosed: true,
    });
  }

  return candles;
}

function cloneDefaultConfig(): AutoSignalConfig {
  return JSON.parse(JSON.stringify(DEFAULT_AUTO_SIGNAL_CONFIG)) as AutoSignalConfig;
}

test('Phase B: Default AutoSignalConfig matches specification & safety locks', () => {
  const cfg = DEFAULT_AUTO_SIGNAL_CONFIG;
  assert.equal(cfg.scanning.primaryTimeframe, '1h');
  assert.equal(cfg.scanning.intervalSec, 60);
  assert.deepEqual(cfg.scanning.majorWatchlist, ['BTC', 'ETH', 'XRP', 'SOL', 'BNB']);
  assert.equal(cfg.scanning.minMarketCapUsd, 1_000_000);
  assert.equal(cfg.scanning.maxMarketCapUsd, 50_000_000);
  assert.equal(cfg.scanning.minExchangeListings, 4);
  assert.equal(cfg.scanning.selectedExchanges.length, 4);
  assert.equal(cfg.risk.minRiskReward, 3);
  assert.equal(cfg.risk.cooldownMinutes, 60);
  assert.equal(Object.keys(cfg.notifications.alertEvents).length, 10);
  assert.equal(cfg.notifications.digest.dailyEnabled, false);
  assert.equal(cfg.notifications.digest.weeklyEnabled, false);

  const check = validateAutoSignalConfig(cfg);
  assert.equal(check.valid, true);
  assert.deepEqual(check.errors, []);
});

test('Phase B: Strict config validation rejects invalid parameter combinations', () => {
  const invalidPayload = {
    scanning: {
      intervalSec: 45,
      selectedExchanges: ['binance', 'bybit'],
      minExchangeListings: 4,
      minMarketCapUsd: 80_000_000,
      maxMarketCapUsd: 10_000_000,
      majorWatchlist: ['BTC', '$$$BAD'],
    },
    strategy: {
      emaFast: 60,
      emaMid: 50,
      emaSlow: 200,
      rsiLongMaxExclusive: 0,
      rsiShortMinExclusive: 100,
      minConfluenceFactors: 7,
    },
    risk: {
      minRiskReward: 6,
      cooldownMinutes: 2,
    },
  };

  const result = validateAutoSignalConfig(invalidPayload);
  assert.equal(result.valid, false);
  assert.ok(result.errors.some((e) => e.includes('intervalSec')));
  assert.ok(result.errors.some((e) => e.includes('minExchangeListings')));
  assert.ok(result.errors.some((e) => e.includes('minMarketCapUsd')));
  assert.ok(result.errors.some((e) => e.includes('watchlist')));
  assert.ok(result.errors.some((e) => e.includes('emaFast < emaMid < emaSlow')));
  assert.ok(result.errors.some((e) => e.includes('rsiLongMaxExclusive')));
  assert.ok(result.errors.some((e) => e.includes('rsiShortMinExclusive')));
  assert.ok(result.errors.some((e) => e.includes('minConfluenceFactors')));
  assert.ok(result.errors.some((e) => e.includes('minRiskReward')));
  assert.ok(result.errors.some((e) => e.includes('cooldownMinutes')));

  const lowRr = validateAutoSignalConfig({ risk: { minRiskReward: 0.5 } });
  assert.equal(lowRr.valid, false);
  assert.ok(lowRr.errors.some((e) => e.includes('minRiskReward')));
});

test('Phase B: Server-side config persistence, versioning, hash tracking, and reset', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctaquant-phaseb-'));
  setSignalConfigDataDirForTests(tmpDir);
  try {
    const initial = loadAutoSignalConfig();
    assert.equal(initial.configVersion, 1);
    assert.equal(initial.executionEnabled, false);
    assert.equal(initial.signalApprovedDefault, false);
    const initialHash = initial.configHash;

    // Invalid save must fail and leave stored config untouched
    const badSave = saveAutoSignalConfig({ risk: { minRiskReward: 9 } });
    assert.equal(badSave.ok, false);
    assert.ok(badSave.errors.length > 0);
    assert.equal(loadAutoSignalConfig().configVersion, 1);

    // Valid partial update increments version and changes configHash
    const goodSave = saveAutoSignalConfig({
      scanning: { intervalSec: 300, majorWatchlist: ['BTC', 'ETH', 'SOL'] },
      strategy: { minAdx: 24, structureConfirmationMode: 'RETEST_REQUIRED' },
      risk: { minRiskReward: 3.5 },
    });
    assert.equal(goodSave.ok, true);
    assert.ok(goodSave.stored);
    assert.equal(goodSave.stored.configVersion, 2);
    assert.notEqual(goodSave.stored.configHash, initialHash);
    assert.equal(goodSave.stored.configHash, computeAutoSignalConfigHash(goodSave.stored.config));

    // Reload from disk confirms persistence and untouched fields preserved
    const reloaded = loadAutoSignalConfig();
    assert.equal(reloaded.configVersion, 2);
    assert.equal(reloaded.config.scanning.intervalSec, 300);
    assert.deepEqual(reloaded.config.scanning.majorWatchlist, ['BTC', 'ETH', 'SOL']);
    assert.equal(reloaded.config.strategy.minAdx, 24);
    assert.equal(reloaded.config.strategy.structureConfirmationMode, 'RETEST_REQUIRED');
    assert.equal(reloaded.config.risk.minRiskReward, 3.5);
    assert.equal(reloaded.config.scanning.primaryTimeframe, '1h');

    // Reset restores defaults and increments version
    const reset = resetAutoSignalConfig();
    assert.equal(reset.configVersion, 3);
    assert.equal(reset.configHash, initialHash);
    assert.equal(reset.config.scanning.intervalSec, 60);
    assert.equal(reset.config.risk.minRiskReward, 3);
  } finally {
    setSignalConfigDataDirForTests(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase B: Valid LONG setup passes all 10 explainable conditions with breakout retest observed', () => {
  const nowMs = Date.UTC(2026, 5, 1, 12, 0, 0);
  // Synthetic closed-candle fixtures across 5m / 15m / 1h stack
  const lowerCandles = buildSyntheticTrendCandles({ count: 90, timeframe: '5m', direction: 'UP', nowMs });
  const primaryCandles = buildSyntheticTrendCandles({
    count: 110,
    timeframe: '15m',
    direction: 'UP',
    nowMs,
    withRetest: true,
    finalRelativeVolumeMultiplier: 1.8,
  });
  const higherCandles = buildSyntheticTrendCandles({ count: 90, timeframe: '1h', direction: 'UP', nowMs });

  const technical = runTechnicalAnalysis(primaryCandles);
  assert.ok(technical);
  // Apply deterministic pullback RSI so all 10 conditions are tested with LONG RSI < 45
  setRsiPath(technical, 40.5, 53, 56);
  const structure = analyzeMarketStructure(primaryCandles);
  const mtf = evaluateMtfConfirmation({
    primaryTimeframe: '15m',
    candidateDirection: 'LONG',
    lowerCandles,
    primaryCandles,
    higherCandles,
    nowMs,
  });
  const confluence = evaluateConfluence(technical, structure, 'LONG');

  const cfg = cloneDefaultConfig();
  cfg.strategy.structureConfirmationMode = 'RETEST_REQUIRED';

  const result = evaluateSignalStrategy({
    closedCandles: primaryCandles,
    technical,
    structure,
    mtf,
    confluence,
    config: cfg,
    nowMs,
  });

  assert.ok(technical);
  assert.equal(result.candidateDirection, 'LONG', `Expected LONG, got ${result.candidateDirection}: ${JSON.stringify(result.longEvaluation.failedConditions)}`);
  assert.equal(result.status, 'PASS');
  assert.equal(result.longEvaluation.passedCount, 10);
  assert.equal(result.longEvaluation.conditions.length, 10);
  assert.equal(result.shortEvaluation.status, 'FAIL');
  assert.equal(result.retestObserved, true);
  assert.ok(result.invalidationReference !== null && result.invalidationReference < technical.latestClose);
  assert.equal(result.confluenceStatus, 'PASS');
  assert.equal(result.signal_approved, false);
  assert.equal(result.execution_enabled, false);
});

test('Phase B: Valid SHORT setup passes all 10 explainable conditions with breakdown retest observed', () => {
  const nowMs = Date.UTC(2026, 5, 1, 12, 0, 0);
  // Synthetic closed-candle fixtures across 5m / 15m / 1h stack
  const lowerCandles = buildSyntheticTrendCandles({ count: 90, timeframe: '5m', direction: 'DOWN', nowMs });
  const primaryCandles = buildSyntheticTrendCandles({
    count: 110,
    timeframe: '15m',
    direction: 'DOWN',
    nowMs,
    withRetest: true,
    finalRelativeVolumeMultiplier: 1.8,
  });
  const higherCandles = buildSyntheticTrendCandles({ count: 90, timeframe: '1h', direction: 'DOWN', nowMs });

  const technical = runTechnicalAnalysis(primaryCandles);
  assert.ok(technical);
  // Apply deterministic pullback RSI so all 10 conditions are tested with a SHORT RSI pullback above 55 that rolled over
  setRsiPath(technical, 59.5, 47, 44);
  const structure = analyzeMarketStructure(primaryCandles);
  const mtf = evaluateMtfConfirmation({
    primaryTimeframe: '15m',
    candidateDirection: 'SHORT',
    lowerCandles,
    primaryCandles,
    higherCandles,
    nowMs,
  });
  const confluence = evaluateConfluence(technical, structure, 'SHORT');

  const cfg = cloneDefaultConfig();
  cfg.strategy.structureConfirmationMode = 'RETEST_REQUIRED';

  const result = evaluateSignalStrategy({
    closedCandles: primaryCandles,
    technical,
    structure,
    mtf,
    confluence,
    config: cfg,
    nowMs,
  });

  assert.ok(technical);
  assert.equal(result.candidateDirection, 'SHORT', `Expected SHORT, got ${result.candidateDirection}: ${JSON.stringify(result.shortEvaluation.failedConditions)}`);
  assert.equal(result.status, 'PASS');
  assert.equal(result.shortEvaluation.passedCount, 10);
  assert.equal(result.longEvaluation.status, 'FAIL');
  assert.equal(result.retestObserved, true);
  assert.ok(result.invalidationReference !== null && result.invalidationReference > technical.latestClose);
  assert.equal(result.signal_approved, false);
  assert.equal(result.execution_enabled, false);
});

test('Phase B: Individual condition failures reject candidate fail-closed (RSI, ADX, RVOL, stop distance, MTF, confluence)', () => {
  const nowMs = Date.UTC(2026, 5, 1, 12, 0, 0);
  const lowerCandles = buildSyntheticTrendCandles({ count: 90, timeframe: '5m', direction: 'UP', nowMs });
  const primaryCandles = buildSyntheticTrendCandles({
    count: 110,
    timeframe: '15m',
    direction: 'UP',
    nowMs,
    withRetest: true,
    finalRelativeVolumeMultiplier: 1.8,
  });
  const higherUp = buildSyntheticTrendCandles({ count: 90, timeframe: '1h', direction: 'UP', nowMs });
  const higherDown = buildSyntheticTrendCandles({ count: 90, timeframe: '1h', direction: 'DOWN', nowMs });

  const baseTechnical = runTechnicalAnalysis(primaryCandles);
  assert.ok(baseTechnical);
  setRsiPath(baseTechnical, 35.5, 53, 56);
  const baseStructure = analyzeMarketStructure(primaryCandles);
  const baseMtf = evaluateMtfConfirmation({
    primaryTimeframe: '15m',
    candidateDirection: 'LONG',
    lowerCandles,
    primaryCandles,
    higherCandles: higherUp,
    nowMs,
  });
  const baseConfluence = evaluateConfluence(baseTechnical, baseStructure, 'LONG');

  // 1. RSI pullback threshold violation (dip must go strictly below 45)
  const failedRsiTech = structuredClone(baseTechnical);
  setRsiPath(failedRsiTech, 45, 53, 56);
  const rsiFail = evaluateSignalStrategy({
    closedCandles: primaryCandles,
    technical: failedRsiTech,
    structure: baseStructure,
    mtf: baseMtf,
    confluence: baseConfluence,
    nowMs,
  });
  assert.equal(rsiFail.candidateDirection, 'NONE');
  assert.equal(rsiFail.longEvaluation.conditions[5].status, 'FAIL');
  assert.ok(rsiFail.longEvaluation.conditions[5].rationale.includes('failed LONG pullback'));
  assert.ok(rsiFail.longEvaluation.conditions[5].rationale.includes('RSI < 45'));

  // 2. Weak ADX failure
  const weakAdxTech = structuredClone(baseTechnical);
  weakAdxTech.momentum.adx14 = 12.4;
  const adxFail = evaluateSignalStrategy({
    closedCandles: primaryCandles,
    technical: weakAdxTech,
    structure: baseStructure,
    mtf: baseMtf,
    confluence: baseConfluence,
    nowMs,
  });
  assert.equal(adxFail.candidateDirection, 'NONE');
  assert.equal(adxFail.longEvaluation.conditions[7].status, 'FAIL');

  // 3. Low relative volume failure
  const lowRvolTech = structuredClone(baseTechnical);
  lowRvolTech.volume.relativeVolume = 0.45;
  const rvolFail = evaluateSignalStrategy({
    closedCandles: primaryCandles,
    technical: lowRvolTech,
    structure: baseStructure,
    mtf: baseMtf,
    confluence: baseConfluence,
    nowMs,
  });
  assert.equal(rvolFail.candidateDirection, 'NONE');
  assert.equal(rvolFail.longEvaluation.conditions[8].status, 'FAIL');

  // 4. Missing structural invalidation OR excessive stop distance
  const noAnchorStruct = structuredClone(baseStructure);
  noAnchorStruct.recentSwingLow = null;
  const noAnchorFail = evaluateSignalStrategy({
    closedCandles: primaryCandles,
    technical: baseTechnical,
    structure: noAnchorStruct,
    mtf: baseMtf,
    confluence: baseConfluence,
    nowMs,
  });
  assert.equal(noAnchorFail.candidateDirection, 'NONE');
  assert.equal(noAnchorFail.longEvaluation.conditions[9].status, 'FAIL');

  const tightStopCfg = cloneDefaultConfig();
  tightStopCfg.risk.maxStopDistancePct = 0.2;
  const wideStopFail = evaluateSignalStrategy({
    closedCandles: primaryCandles,
    technical: baseTechnical,
    structure: baseStructure,
    mtf: baseMtf,
    confluence: baseConfluence,
    config: tightStopCfg,
    nowMs,
  });
  assert.equal(wideStopFail.candidateDirection, 'NONE');
  assert.equal(wideStopFail.longEvaluation.conditions[9].status, 'FAIL');
  assert.ok(wideStopFail.longEvaluation.conditions[9].rationale.includes('max stop distance'));

  // 5. Conflicting MTF (higher timeframe bearish while primary bullish)
  const conflictingMtf = evaluateMtfConfirmation({
    primaryTimeframe: '15m',
    candidateDirection: 'LONG',
    lowerCandles,
    primaryCandles,
    higherCandles: higherDown,
    nowMs,
  });
  const mtfFail = evaluateSignalStrategy({
    closedCandles: primaryCandles,
    technical: baseTechnical,
    structure: baseStructure,
    mtf: conflictingMtf,
    confluence: baseConfluence,
    nowMs,
  });
  assert.equal(mtfFail.candidateDirection, 'NONE');
  assert.equal(mtfFail.longEvaluation.conditions[0].status, 'FAIL');

  // 6. Blocked/missing MTF data fails closed with BLOCKED status
  const blockedMtfRes = evaluateSignalStrategy({
    closedCandles: primaryCandles,
    technical: baseTechnical,
    structure: baseStructure,
    mtf: null,
    confluence: baseConfluence,
    nowMs,
  });
  assert.equal(blockedMtfRes.candidateDirection, 'NONE');
  assert.equal(blockedMtfRes.status, 'BLOCKED');

  // 7. Confluence minimum threshold & conflict enforcement
  const lowConf = structuredClone(baseConfluence);
  lowConf.alignedFactors = 3;
  lowConf.conflictingFactors = 0;
  const confFail = evaluateSignalStrategy({
    closedCandles: primaryCandles,
    technical: baseTechnical,
    structure: baseStructure,
    mtf: baseMtf,
    confluence: lowConf,
    nowMs,
  });
  assert.equal(confFail.candidateDirection, 'NONE');
  assert.equal(confFail.confluenceStatus, 'FAIL');
});

test('Phase B: RETEST_REQUIRED rejects un-retested breakout while BOS_OR_CHOCH accepts it & custom EMA periods work', () => {
  const nowMs = Date.UTC(2026, 5, 1, 12, 0, 0);
  const lowerCandles = buildSyntheticTrendCandles({ count: 90, timeframe: '5m', direction: 'UP', nowMs });
  // End at count=102 (2 bullish recovery bars after pullback trough, still below prior swing high at phase=5),
  // then append a single fresh breakout candle on the final closed bar (zero subsequent retest bars).
  const primaryCandles = buildSyntheticTrendCandles({
    count: 102,
    timeframe: '15m',
    direction: 'UP',
    nowMs,
    withRetest: false,
    finalRelativeVolumeMultiplier: 1.0,
  });
  const interimStruct = analyzeMarketStructure(primaryCandles);
  const swingHigh = interimStruct.recentSwingHigh?.price ?? primaryCandles[primaryCandles.length - 1].close + 1;
  const last = primaryCandles[primaryCandles.length - 1];
  const breakoutClose = Math.max(last.close + 1.5, swingHigh + 1.2);
  // Shift candle timestamps back by 1 bar and append final fresh breakout bar
  const tfMs = TIMEFRAME_MS['15m'];
  const shifted: OhlcvCandle[] = primaryCandles.map((c) => ({
    ...c,
    openTime: c.openTime - tfMs,
    closeTime: c.closeTime - tfMs,
  }));
  shifted.push({
    openTime: last.openTime,
    closeTime: last.closeTime,
    open: last.close,
    high: breakoutClose + 0.3,
    low: last.close - 0.2,
    close: breakoutClose,
    volume: 1900,
    quoteVolume: 1900 * breakoutClose,
    isClosed: true,
  });

  const higherCandles = buildSyntheticTrendCandles({ count: 90, timeframe: '1h', direction: 'UP', nowMs });
  const technical = runTechnicalAnalysis(shifted);
  assert.ok(technical);
  const structure = analyzeMarketStructure(shifted);
  const mtf = evaluateMtfConfirmation({
    primaryTimeframe: '15m',
    candidateDirection: 'LONG',
    lowerCandles,
    primaryCandles: shifted,
    higherCandles,
    nowMs,
  });
  // Keep RSI inside LONG pullback bounds deterministically for this specific retest-mode comparison
  setRsiPath(technical, 35.5, 53, 56);
  const confluence = evaluateConfluence(technical, structure, 'LONG');

  const requireRetestCfg = cloneDefaultConfig();
  requireRetestCfg.strategy.structureConfirmationMode = 'RETEST_REQUIRED';
  requireRetestCfg.strategy.emaFast = 10;
  requireRetestCfg.strategy.emaMid = 30;
  requireRetestCfg.strategy.emaSlow = 90;

  const rejected = evaluateSignalStrategy({
    closedCandles: shifted,
    technical,
    structure,
    mtf,
    confluence,
    config: requireRetestCfg,
    nowMs,
  });
  assert.equal(rejected.candidateDirection, 'NONE');
  assert.equal(rejected.longEvaluation.conditions[1].status, 'PASS'); // custom EMA 10 > EMA 30 works
  assert.equal(rejected.longEvaluation.conditions[4].status, 'FAIL'); // RETEST_REQUIRED rejects latest-bar breakout

  const bosOrChochCfg = cloneDefaultConfig();
  bosOrChochCfg.strategy.structureConfirmationMode = 'BOS_OR_CHOCH';
  bosOrChochCfg.strategy.emaFast = 10;
  bosOrChochCfg.strategy.emaMid = 30;
  bosOrChochCfg.strategy.emaSlow = 90;

  const accepted = evaluateSignalStrategy({
    closedCandles: shifted,
    technical,
    structure,
    mtf,
    confluence,
    config: bosOrChochCfg,
    nowMs,
  });
  assert.equal(
    accepted.candidateDirection,
    'LONG',
    `Expected LONG in BOS_OR_CHOCH mode, failures=${JSON.stringify(accepted.longEvaluation.failedConditions)}, rejections=${JSON.stringify(accepted.rejectionReasons)}`
  );
  assert.equal(accepted.retestObserved, false);
  assert.equal(accepted.signal_approved, false);
  assert.equal(accepted.execution_enabled, false);
});

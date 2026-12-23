import assert from 'node:assert/strict';
import test from 'node:test';
import { setRsiPath } from './rsiFixture.ts';
import { evaluateEntryPrecision } from '../server/engines/entryPrecision.ts';
import { runTechnicalAnalysis } from '../server/engines/indicators.ts';
import { analyzeLiquidityIntelligence } from '../server/engines/liquidity.ts';
import { evaluateMarketRegime } from '../server/engines/marketRegime.ts';
import { evaluateMtfConfirmation } from '../server/engines/mtf.ts';
import { analyzeMarketStructure } from '../server/engines/structure.ts';
import { DEFAULT_AUTO_SIGNAL_CONFIG } from '../server/storage/signalConfigStore.ts';
import { TIMEFRAME_MS, type OhlcvCandle } from '../src/types/market.ts';

function buildConfirmedBullCandles(nowMs: number, timeframe: '5m' | '15m' | '1h' | '4h' = '1h'): OhlcvCandle[] {
  const stepMs = TIMEFRAME_MS[timeframe];
  const lastClosedOpen = nowMs - 20_000 - stepMs;
  const count = 140;
  const start = lastClosedOpen - (count - 1) * stepMs;
  const candles: OhlcvCandle[] = [];
  let price = 200;

  for (let i = 0; i < count - 3; i += 1) {
    const wave = i % 10;
    const step = wave < 6 ? 1.15 : -0.92;
    const open = price;
    const close = Math.max(20, price + step);
    const high = Math.max(open, close) + 0.45;
    const low = Math.max(10, Math.min(open, close) - 0.45);
    const openTime = start + i * stepMs;
    candles.push({
      openTime,
      closeTime: openTime + stepMs - 1,
      open,
      high,
      low,
      close,
      volume: 1000,
      quoteVolume: 1000 * close,
      isClosed: true,
    });
    price = close;
  }

  const struct = analyzeMarketStructure(candles);
  const swingHigh = struct.recentSwingHigh?.price ?? price + 1.5;

  // Bar -3: breakout bar closing cleanly above swingHigh with elevated volume
  const b1Open = price;
  const b1Close = Math.max(price + 1.2, swingHigh + 1.3);
  candles.push({
    openTime: start + (count - 3) * stepMs,
    closeTime: start + (count - 2) * stepMs - 1,
    open: b1Open,
    high: b1Close + 0.3,
    low: b1Open - 0.3,
    close: b1Close,
    volume: 1500,
    quoteVolume: 1500 * b1Close,
    isClosed: true,
  });

  // Bar -2: retest bar tapping swingHigh and holding above it
  const b2Open = b1Close;
  const b2Close = swingHigh + 0.9;
  candles.push({
    openTime: start + (count - 2) * stepMs,
    closeTime: start + (count - 1) * stepMs - 1,
    open: b2Open,
    high: b2Open + 0.35,
    low: swingHigh - 0.1,
    close: b2Close,
    volume: 1300,
    quoteVolume: 1300 * b2Close,
    isClosed: true,
  });

  // Bar -1: follow-through bullish confirmation close with above-average volume
  const b3Open = b2Close;
  const b3Close = b2Close + 1.4;
  candles.push({
    openTime: start + (count - 1) * stepMs,
    closeTime: start + count * stepMs - 1,
    open: b3Open,
    high: b3Close + 0.25,
    low: b3Open - 0.2,
    close: b3Close,
    volume: 1650,
    quoteVolume: 1650 * b3Close,
    isClosed: true,
  });

  return candles;
}

test('Phase 4 Entry Precision: returns ENTRY_READY when Breakout, Retest, BOS, Volume, Momentum, HTF Bias, and Deviation pass', () => {
  const nowMs = Date.UTC(2026, 6, 12, 12, 0, 0);
  const lowerCandles = buildConfirmedBullCandles(nowMs, '15m');
  const primaryCandles = buildConfirmedBullCandles(nowMs, '1h');
  const higherCandles = buildConfirmedBullCandles(nowMs, '4h');

  const technical = runTechnicalAnalysis(primaryCandles);
  assert.ok(technical);
  // Apply a deterministic LONG pullback-and-recovery RSI path to test ENTRY_READY under default rules
  setRsiPath(technical, 35.5, 53, 56);
  const structure = analyzeMarketStructure(primaryCandles);
  const mtf = evaluateMtfConfirmation({
    primaryTimeframe: '1h',
    candidateDirection: 'LONG',
    lowerCandles,
    primaryCandles,
    higherCandles,
    nowMs,
  });
  const marketRegime = evaluateMarketRegime({
    closedCandles: primaryCandles,
    technical,
    structure,
    timeframe: '1h',
    nowMs,
  });
  const liqIntel = analyzeLiquidityIntelligence({
    closedCandles: primaryCandles,
    structure,
    candidateDirection: 'LONG',
    nowMs,
  });

  const latestPrice = primaryCandles[primaryCandles.length - 1].close;
  const res = evaluateEntryPrecision({
    candidateDirection: 'LONG',
    closedCandles: primaryCandles,
    technical,
    structure,
    mtf,
    marketRegime,
    liquidityIntelligence: liqIntel,
    currentMarketPrice: latestPrice,
    timeframe: '1h',
    config: DEFAULT_AUTO_SIGNAL_CONFIG,
    nowMs,
  });

  assert.equal(res.state, 'ENTRY_READY');
  assert.equal(res.entryReady, true);
  assert.equal(res.status, 'PASS');
  assert.equal(res.bosConfirmed, true);
  assert.equal(res.htfBiasAligned, true);
  assert.equal(res.entryDeviationValid, true);
  assert.ok(res.confirmations.length >= 8);
});

test('Phase 4 Entry Precision: distinguishes WAITING_FOR_SETUP, WAITING_FOR_CONFIRMATION, ENTRY_EXPIRED, and INVALIDATED states', () => {
  const nowMs = Date.UTC(2026, 6, 12, 12, 0, 0);
  const lowerCandles = buildConfirmedBullCandles(nowMs, '15m');
  const primaryCandles = buildConfirmedBullCandles(nowMs, '1h');
  const higherCandles = buildConfirmedBullCandles(nowMs, '4h');
  const technical = runTechnicalAnalysis(primaryCandles);
  const structure = analyzeMarketStructure(primaryCandles);
  const mtf = evaluateMtfConfirmation({
    primaryTimeframe: '1h',
    candidateDirection: 'LONG',
    lowerCandles,
    primaryCandles,
    higherCandles,
    nowMs,
  });
  const marketRegime = evaluateMarketRegime({
    closedCandles: primaryCandles,
    technical,
    structure,
    timeframe: '1h',
    nowMs,
  });

  // 1. NONE candidate -> WAITING_FOR_SETUP
  const noneRes = evaluateEntryPrecision({
    candidateDirection: 'NONE',
    closedCandles: primaryCandles,
    technical,
    structure,
    mtf,
    nowMs,
  });
  assert.equal(noneRes.state, 'WAITING_FOR_SETUP');
  assert.equal(noneRes.entryReady, false);

  // 2. Price chased 6% away -> ENTRY_EXPIRED
  const chasedRes = evaluateEntryPrecision({
    candidateDirection: 'LONG',
    closedCandles: primaryCandles,
    technical,
    structure,
    mtf,
    marketRegime,
    currentMarketPrice: primaryCandles[primaryCandles.length - 1].close * 1.06,
    timeframe: '1h',
    nowMs,
  });
  assert.equal(chasedRes.state, 'ENTRY_EXPIRED');
  assert.equal(chasedRes.entryReady, false);
  assert.equal(chasedRes.entryDeviationValid, false);

  // 3. Opposing structure bias -> INVALIDATED
  const invalidatedRes = evaluateEntryPrecision({
    candidateDirection: 'SHORT',
    closedCandles: primaryCandles,
    technical,
    structure,
    mtf,
    marketRegime,
    currentMarketPrice: primaryCandles[primaryCandles.length - 1].close,
    timeframe: '1h',
    nowMs,
  });
  assert.equal(invalidatedRes.state, 'INVALIDATED');
  assert.equal(invalidatedRes.entryReady, false);

  // 4. Tight RETEST_REQUIRED without recent retest touch -> WAITING_FOR_CONFIRMATION
  const baseStruct = analyzeMarketStructure(primaryCandles);
  const noRetestStruct = {
    ...baseStruct,
    fairValueGaps: [],
    events: baseStruct.events.map((e, idx, arr) =>
      idx === arr.length - 1 ? { ...e, index: primaryCandles.length - 1 } : e
    ),
    latestEvent: baseStruct.latestEvent
      ? { ...baseStruct.latestEvent, index: primaryCandles.length - 1 }
      : null,
  };
  const waitConfirm = evaluateEntryPrecision({
    candidateDirection: 'LONG',
    closedCandles: primaryCandles,
    technical,
    structure: noRetestStruct,
    mtf,
    marketRegime,
    currentMarketPrice: primaryCandles[primaryCandles.length - 1].close,
    timeframe: '1h',
    config: {
      ...DEFAULT_AUTO_SIGNAL_CONFIG,
      strategy: {
        ...DEFAULT_AUTO_SIGNAL_CONFIG.strategy,
        structureConfirmationMode: 'RETEST_REQUIRED',
      },
    },
    nowMs,
  });
  assert.equal(waitConfirm.state, 'WAITING_FOR_CONFIRMATION');
  assert.equal(waitConfirm.entryReady, false);
});

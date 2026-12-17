import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeLiquidityIntelligence } from '../server/engines/liquidity.ts';
import { analyzeMarketStructure } from '../server/engines/structure.ts';
import { TIMEFRAME_MS, type OhlcvCandle, type OrderBookSnapshot } from '../src/types/market.ts';

function buildSweepAndEqualLevelsCandles(nowMs: number): OhlcvCandle[] {
  const stepMs = TIMEFRAME_MS['15m'];
  const start = nowMs - 80 * stepMs;
  const candles: OhlcvCandle[] = [];

  for (let i = 0; i < 80; i += 1) {
    const openTime = start + i * stepMs;
    let open = 100;
    let close = 100.1;
    let high = 100.4;
    let low = 99.7;
    let volume = 1000;

    // Create two clean Equal Highs peaks around 105.0 at i=20 and i=40
    if (i === 18 || i === 38) {
      open = 103.5;
      close = 104.2;
      high = 104.5;
      low = 103.2;
    } else if (i === 19 || i === 39) {
      open = 104.2;
      close = 104.6;
      high = 105.02;
      low = 103.8;
    } else if (i === 20 || i === 40) {
      open = 104.6;
      close = 103.2;
      high = 104.7;
      low = 103.0;
    } else if (i === 21 || i === 41) {
      open = 103.2;
      close = 102.0;
      high = 103.3;
      low = 101.8;
    }

    // Create two clean Equal Lows troughs around 95.0 at i=30 and i=55
    if (i === 28 || i === 53) {
      open = 96.5;
      close = 95.6;
      high = 96.7;
      low = 95.5;
    } else if (i === 29 || i === 54) {
      open = 95.6;
      close = 95.3;
      high = 95.8;
      low = 95.0;
    } else if (i === 30 || i === 55) {
      open = 95.3;
      close = 96.8;
      high = 97.0;
      low = 95.2;
    } else if (i === 31 || i === 56) {
      open = 96.8;
      close = 98.2;
      high = 98.4;
      low = 96.5;
    }

    // Sell-side sweep & bullish stop-hunt rejection bar at i=78 (pierces 95.0 to 94.1, closes 95.5)
    if (i === 78) {
      open = 95.4;
      close = 95.55;
      high = 95.7;
      low = 94.1;
      volume = 2800;
    } else if (i === 79) {
      open = 95.55;
      close = 95.7;
      high = 96.0;
      low = 95.4;
      volume = 1900;
    }

    candles.push({
      openTime,
      closeTime: openTime + stepMs - 1,
      open,
      high,
      low,
      close,
      volume,
      quoteVolume: volume * close,
      isClosed: true,
    });
  }

  return candles;
}

function makeOrderBook(nowMs: number, bidDominant: boolean, normalized = true): OrderBookSnapshot {
  const bidVol = bidDominant ? 250 : 40;
  const askVol = bidDominant ? 40 : 250;
  return {
    exchange: 'binance',
    exchangeSymbol: 'ETHUSDT',
    bids: [
      { price: 95.65, rawQuantity: bidVol, baseQuantity: bidVol, quoteNotional: 95.65 * bidVol },
      { price: 95.55, rawQuantity: bidVol, baseQuantity: bidVol, quoteNotional: 95.55 * bidVol },
    ],
    asks: [
      { price: 95.75, rawQuantity: askVol, baseQuantity: askVol, quoteNotional: 95.75 * askVol },
      { price: 95.85, rawQuantity: askVol, baseQuantity: askVol, quoteNotional: 95.85 * askVol },
    ],
    exchangeTimestamp: nowMs - 500,
    fetchedAt: new Date(nowMs).toISOString(),
    ageMs: 500,
    quantityUnit: normalized ? 'BASE' : 'UNKNOWN',
    quantityNormalized: normalized,
    contractMultiplier: 1,
    source: 'test-fixture',
  };
}

test('Phase 3 Liquidity Intelligence: detects Equal Highs/Lows, Sell-Side sweep, Stop Hunt, L2 Imbalance & Absorption without claiming hidden stop orders', () => {
  const nowMs = Date.UTC(2026, 6, 11, 12, 0, 0);
  const candles = buildSweepAndEqualLevelsCandles(nowMs);
  const structure = analyzeMarketStructure(candles);
  const orderBook = makeOrderBook(nowMs, true, true);

  const liq = analyzeLiquidityIntelligence({
    closedCandles: candles,
    structure,
    orderBook,
    candidateDirection: 'LONG',
    nowMs,
  });

  assert.equal(liq.observableEvidenceOnly, true);
  assert.ok(liq.hiddenOrdersDisclaimer.toLowerCase().includes('hidden'));
  assert.ok(liq.equalHighs.length >= 1, 'Expected at least 1 Equal High cluster');
  assert.ok(liq.equalLows.length >= 1, 'Expected at least 1 Equal Low cluster');
  assert.ok(liq.buySideLiquidity.length >= 1);
  assert.ok(liq.sellSideLiquidity.length >= 1);
  assert.ok(
    liq.sweeps.some((s) => s.side === 'SELL_SIDE' && s.reclaimed),
    'Expected reclaimed SELL_SIDE liquidity sweep'
  );
  assert.ok(
    liq.stopHunts.some((sh) => sh.detected && sh.directionBias === 'BULLISH_REVERSAL'),
    'Expected observable bullish stop-hunt pattern'
  );
  assert.equal(liq.orderBookImbalance.available, true);
  assert.equal(liq.orderBookImbalance.bias, 'BID_DOMINANT');
  assert.equal(liq.orderBookAbsorption.detected, true);
  assert.equal(liq.orderBookAbsorption.side, 'BID_ABSORPTION');
  assert.equal(liq.zoneValidation.alignedSweepPresent, true);
});

test('Phase 3 Liquidity Intelligence: degrades gracefully when L2 order book is unnormalized or insufficient candles exist', () => {
  const nowMs = Date.UTC(2026, 6, 11, 12, 0, 0);
  const candles = buildSweepAndEqualLevelsCandles(nowMs);
  const unnormalizedBook = makeOrderBook(nowMs, true, false);

  const resUnnorm = analyzeLiquidityIntelligence({
    closedCandles: candles,
    orderBook: unnormalizedBook,
    candidateDirection: 'LONG',
    nowMs,
  });
  assert.equal(resUnnorm.orderBookImbalance.available, false);
  assert.equal(resUnnorm.orderBookImbalance.bias, 'UNAVAILABLE');
  assert.equal(resUnnorm.orderBookAbsorption.detected, false);

  const resInsufficient = analyzeLiquidityIntelligence({
    closedCandles: candles.slice(0, 10),
    orderBook: unnormalizedBook,
    candidateDirection: 'LONG',
    nowMs,
  });
  assert.equal(resInsufficient.zoneValidation.status, 'UNAVAILABLE');
  assert.equal(resInsufficient.equalHighs.length, 0);
  assert.equal(resInsufficient.equalLows.length, 0);
});

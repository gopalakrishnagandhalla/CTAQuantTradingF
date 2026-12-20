import assert from 'node:assert/strict';
import test from 'node:test';
import { simulateExchangeOrderExecution } from '../server/engines/executionSimulator.ts';
import { runTechnicalAnalysis } from '../server/engines/indicators.ts';
import { analyzeLiquidityIntelligence } from '../server/engines/liquidity.ts';
import { evaluateMarketRegime } from '../server/engines/marketRegime.ts';
import { evaluateBreakoutRetestStrategy } from '../server/engines/strategies/breakoutRetest.ts';
import { evaluateLiquiditySweepReversalStrategy } from '../server/engines/strategies/liquiditySweepReversal.ts';
import { evaluateMeanReversionStrategy } from '../server/engines/strategies/meanReversion.ts';
import { selectMetaStrategy } from '../server/engines/strategies/metaStrategySelector.ts';
import { evaluateTrendContinuationStrategy } from '../server/engines/strategies/trendContinuation.ts';
import { analyzeMarketStructure } from '../server/engines/structure.ts';
import {
  TIMEFRAME_MS,
  type ModularStrategyEvaluation,
  type NormalizedContract,
  type OhlcvCandle,
  type OrderBookSnapshot,
} from '../src/types/market.ts';

function buildTrendCandles(count: number, nowMs: number): OhlcvCandle[] {
  const step = TIMEFRAME_MS['15m'];
  const start = nowMs - 30_000 - count * step;
  const out: OhlcvCandle[] = [];
  let p = 100;
  for (let i = 0; i < count; i += 1) {
    const wave = i % 10;
    const delta = wave < 7 ? 0.6 : -0.35;
    const open = p;
    const close = Math.max(10, open + delta);
    const openTime = start + i * step;
    out.push({
      openTime,
      closeTime: openTime + step - 1,
      open,
      high: Math.max(open, close) + 0.3,
      low: Math.max(5, Math.min(open, close) - 0.3),
      close,
      volume: 1200,
      quoteVolume: 1200 * close,
      isClosed: true,
    });
    p = close;
  }
  return out;
}

test('Phase 6 Modular Strategies: all 4 engines evaluate deterministically with safety locks enforced', () => {
  const nowMs = Date.UTC(2026, 7, 10, 12, 0, 0);
  const candles = buildTrendCandles(120, nowMs);
  const technical = runTechnicalAnalysis(candles)!;
  const structure = analyzeMarketStructure(candles);
  const marketRegime = evaluateMarketRegime({
    closedCandles: candles,
    technical,
    structure,
    timeframe: '15m',
    nowMs,
  });
  const liquidityIntelligence = analyzeLiquidityIntelligence({
    closedCandles: candles,
    structure,
    candidateDirection: 'LONG',
    nowMs,
  });

  const s1 = evaluateTrendContinuationStrategy({
    closedCandles: candles,
    technical,
    structure,
    marketRegime,
    liquidityIntelligence,
  });
  const s2 = evaluateLiquiditySweepReversalStrategy({
    closedCandles: candles,
    technical,
    structure,
    marketRegime,
    liquidityIntelligence,
  });
  const s3 = evaluateBreakoutRetestStrategy({
    closedCandles: candles,
    technical,
    structure,
    marketRegime,
  });
  const s4 = evaluateMeanReversionStrategy({
    closedCandles: candles,
    technical,
    marketRegime,
  });

  for (const s of [s1, s2, s3, s4]) {
    assert.equal(s.signal_approved, false);
    assert.equal(s.execution_enabled, false);
  }
  assert.equal(s4.triggered, false); // Mean reversion disabled outside range/low-vol
});

test('Phase 6 Meta-Strategy Selector: chooses strictly by historical OOS expectancy and min sample size', () => {
  const mkEval = (
    strategyId: ModularStrategyEvaluation['strategyId'],
    triggered: boolean,
    suitableRegimes: ModularStrategyEvaluation['suitableRegimes']
  ): ModularStrategyEvaluation => ({
    strategyId,
    label: strategyId,
    triggered,
    direction: triggered ? 'LONG' : 'NONE',
    referenceEntry: 100,
    stopLossReference: 98,
    targetPrice: 104,
    riskRewardRatio: 2,
    reasons: [],
    blockingReasons: triggered ? [] : ['not triggered'],
    suitableRegimes,
    signal_approved: false,
    execution_enabled: false,
  });

  const evaluations = [
    mkEval('TREND_CONTINUATION', true, ['STRONG_BULLISH_TREND', 'STRONG_BEARISH_TREND']),
    mkEval('BREAKOUT_RETEST', true, ['STRONG_BULLISH_TREND', 'STRONG_BEARISH_TREND']),
    mkEval('MEAN_REVERSION', true, ['SIDEWAYS_RANGE']),
  ];

  // Insufficient OOS sample -> returns NO_ELIGIBLE_STRATEGY
  const noSample = selectMetaStrategy({
    regime: 'STRONG_BULLISH_TREND',
    evaluations,
    minRequiredOosTrades: 20,
    oosRecords: [
      { strategyId: 'TREND_CONTINUATION', regime: 'STRONG_BULLISH_TREND', oosTradeCount: 8, oosNetExpectancyR: 0.9, oosProfitFactor: 2.1, oosMaxDrawdownPct: 4 },
    ],
  });
  assert.equal(noSample.selectedStrategyId, null);
  assert.equal(noSample.selectionBasis, 'NO_ELIGIBLE_STRATEGY');

  // With sufficient sample, chooses highest positive OOS expectancy (BREAKOUT_RETEST 0.45R > TREND_CONTINUATION 0.25R)
  const picked = selectMetaStrategy({
    regime: 'STRONG_BULLISH_TREND',
    evaluations,
    minRequiredOosTrades: 20,
    oosRecords: [
      { strategyId: 'TREND_CONTINUATION', regime: 'STRONG_BULLISH_TREND', oosTradeCount: 30, oosNetExpectancyR: 0.25, oosProfitFactor: 1.4, oosMaxDrawdownPct: 6 },
      { strategyId: 'BREAKOUT_RETEST', regime: 'STRONG_BULLISH_TREND', oosTradeCount: 25, oosNetExpectancyR: 0.45, oosProfitFactor: 1.7, oosMaxDrawdownPct: 5 },
      { strategyId: 'MEAN_REVERSION', regime: 'STRONG_BULLISH_TREND', oosTradeCount: 100, oosNetExpectancyR: 1.5, oosProfitFactor: 3.0, oosMaxDrawdownPct: 2 },
    ],
  });
  assert.equal(picked.selectedStrategyId, 'BREAKOUT_RETEST');
  assert.equal(picked.selectionBasis, 'OOS_EXPECTANCY');
  assert.equal(picked.signal_approved, false);
  assert.equal(picked.execution_enabled, false);
});

test('Phase 4 Execution Simulator: validates tick/lot/minNotional, L2 VWAP fill, leverage caps, and keeps execution_enabled=false', () => {
  const contract: NormalizedContract = {
    exchange: 'binance',
    exchangeSymbol: 'BTCUSDT',
    canonicalAssetId: 'BTC',
    baseCurrency: 'BTC',
    quoteCurrency: 'USDT',
    settlementCurrency: 'USDT',
    contractType: 'PERPETUAL',
    active: true,
    contractMultiplier: 1,
    contractValueCurrency: 'BTC',
    quantityUnit: 'BASE',
    quantityNormalized: true,
    tickSize: 0.1,
    quantityStep: 0.01,
    minOrderQty: 0.01,
    maxOrderQty: 100,
    minNotional: 10,
    verified: true,
    verificationIssues: [],
    source: 'test',
    fetchedAt: new Date().toISOString(),
  };

  const book: OrderBookSnapshot = {
    exchange: 'binance',
    exchangeSymbol: 'BTCUSDT',
    bids: [{ price: 59999, rawQuantity: 2, baseQuantity: 2, quoteNotional: 119998 }],
    asks: [
      { price: 60001, rawQuantity: 0.5, baseQuantity: 0.5, quoteNotional: 30000.5 },
      { price: 60010, rawQuantity: 1.0, baseQuantity: 1.0, quoteNotional: 60010 },
    ],
    exchangeTimestamp: Date.now(),
    fetchedAt: new Date().toISOString(),
    ageMs: 200,
    quantityUnit: 'BASE',
    quantityNormalized: true,
    contractMultiplier: 1,
    source: 'test',
  };

  const accepted = simulateExchangeOrderExecution({
    exchange: 'binance',
    exchangeSymbol: 'BTCUSDT',
    side: 'LONG',
    orderType: 'MARKET',
    requestedPrice: 60001.07,
    requestedBaseQty: 0.859,
    orderBook: book,
    contract,
    leverage: 2,
    maxLeverage: 5,
    feeBps: 5,
  });
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.normalizedBaseQty, 0.85);
  assert.equal(accepted.execution_enabled, false);
  assert.equal(accepted.signal_approved, false);
  assert.ok(accepted.estimatedFillPrice !== null && accepted.estimatedFillPrice > 60001);

  const rejectedLev = simulateExchangeOrderExecution({
    exchange: 'binance',
    exchangeSymbol: 'BTCUSDT',
    side: 'LONG',
    orderType: 'MARKET',
    requestedPrice: 60001,
    requestedBaseQty: 10, // exceeds L2 book depth AND leverage
    orderBook: book,
    contract,
    leverage: 10,
    maxLeverage: 5,
  });
  assert.equal(rejectedLev.accepted, false);
  assert.equal(rejectedLev.liquiditySufficient, false);
  assert.ok(rejectedLev.rejectionReasons.length >= 2);
});

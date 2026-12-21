import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateConfluence } from '../server/engines/confluence.ts';
import { validateMarketDataQuality } from '../server/engines/dataQuality.ts';
import { evaluateEntryPrecision } from '../server/engines/entryPrecision.ts';
import { evaluateFundingConfirmation } from '../server/engines/funding.ts';
import { runTechnicalAnalysis } from '../server/engines/indicators.ts';
import { analyzeLiquidityIntelligence, evaluateLiquidityAndSlippage } from '../server/engines/liquidity.ts';
import { evaluateMarketRegime } from '../server/engines/marketRegime.ts';
import { evaluateMtfConfirmation } from '../server/engines/mtf.ts';
import { buildMultiTargetRiskPlan } from '../server/engines/riskGeometryEngine.ts';
import { buildResearchSetup } from '../server/engines/riskSetup.ts';
import { analyzeMarketStructure } from '../server/engines/structure.ts';
import { runIndependentResearchVerification } from '../server/engines/verifier.ts';
import { TIMEFRAME_MS, type FundingSnapshot, type NormalizedContract, type OhlcvCandle, type OrderBookSnapshot } from '../src/types/market.ts';

function buildBullTrend(timeframe: '15m' | '1h' | '4h', nowMs: number, count = 140): OhlcvCandle[] {
  const stepMs = TIMEFRAME_MS[timeframe];
  const lastClosedOpen = nowMs - 20_000 - stepMs;
  const start = lastClosedOpen - (count - 1) * stepMs;
  const candles: OhlcvCandle[] = [];
  let price = 200;

  for (let i = 0; i < count - 3; i += 1) {
    const wave = i % 10;
    const step = wave < 6 ? 1.15 : -0.92;
    const open = price;
    const close = Math.max(20, price + step);
    const openTime = start + i * stepMs;
    candles.push({
      openTime,
      closeTime: openTime + stepMs - 1,
      open,
      high: Math.max(open, close) + 0.45,
      low: Math.max(10, Math.min(open, close) - 0.45),
      close,
      volume: 1000,
      quoteVolume: 1000 * close,
      isClosed: true,
    });
    price = close;
  }

  const interim = analyzeMarketStructure(candles);
  const swingHigh = interim.recentSwingHigh?.price ?? price + 1.5;

  const b1Open = price;
  const b1Close = Math.max(price + 1.2, swingHigh + 1.2);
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

function makeOrderBook(price: number, nowMs: number): OrderBookSnapshot {
  return {
    exchange: 'okx',
    exchangeSymbol: 'BTC-USDT-SWAP',
    bids: [
      { price: price - 0.1, rawQuantity: 400, baseQuantity: 400, quoteNotional: (price - 0.1) * 400 },
      { price: price - 0.2, rawQuantity: 400, baseQuantity: 400, quoteNotional: (price - 0.2) * 400 },
    ],
    asks: [
      { price: price + 0.1, rawQuantity: 400, baseQuantity: 400, quoteNotional: (price + 0.1) * 400 },
      { price: price + 0.2, rawQuantity: 400, baseQuantity: 400, quoteNotional: (price + 0.2) * 400 },
    ],
    exchangeTimestamp: nowMs - 500,
    fetchedAt: new Date(nowMs).toISOString(),
    ageMs: 500,
    quantityUnit: 'BASE',
    quantityNormalized: true,
    contractMultiplier: 1,
    source: 'test-fixture',
  };
}

function makeFunding(nowMs: number): FundingSnapshot {
  return {
    exchange: 'okx',
    exchangeSymbol: 'BTC-USDT-SWAP',
    fundingRate: 0.0001,
    nextFundingTime: nowMs + 4 * 3600_000,
    fundingIntervalHours: 8,
    exchangeTimestamp: nowMs - 500,
    fetchedAt: new Date(nowMs).toISOString(),
    source: 'test-fixture',
  };
}

function makeContract(nowMs: number): NormalizedContract {
  return {
    exchange: 'okx',
    exchangeSymbol: 'BTC-USDT-SWAP',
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
    quantityStep: 0.001,
    minOrderQty: 0.001,
    maxOrderQty: 1000,
    minNotional: 5,
    verified: true,
    verificationIssues: [],
    source: 'test-fixture',
    fetchedAt: new Date(nowMs).toISOString(),
  };
}

test('Phase 6 Independent Verifier: recomputes indicators, contract identity, regime, and blocks tampered snapshots', () => {
  const nowMs = Date.UTC(2026, 6, 14, 12, 0, 0);
  const lower = buildBullTrend('15m', nowMs);
  const primary = buildBullTrend('1h', nowMs);
  const higher = buildBullTrend('4h', nowMs);
  const latestClose = primary[primary.length - 1].close;

  const { report: dataQuality, validClosedCandles } = validateMarketDataQuality(primary, {
    timeframe: '1h',
    minClosedCandles: 60,
    nowMs,
    requireOrderBook: false,
  });
  const technical = runTechnicalAnalysis(validClosedCandles)!;
  const structure = analyzeMarketStructure(validClosedCandles);
  const marketRegime = evaluateMarketRegime({
    closedCandles: validClosedCandles,
    technical,
    structure,
    timeframe: '1h',
    nowMs,
  });
  const liquidityIntelligence = analyzeLiquidityIntelligence({
    closedCandles: validClosedCandles,
    structure,
    orderBook: makeOrderBook(latestClose, nowMs),
    candidateDirection: 'LONG',
    nowMs,
  });
  const mtf = evaluateMtfConfirmation({
    primaryTimeframe: '1h',
    candidateDirection: 'LONG',
    lowerCandles: lower,
    primaryCandles: primary,
    higherCandles: higher,
    nowMs,
  });
  const liquidity = evaluateLiquidityAndSlippage(makeOrderBook(latestClose, nowMs), 'LONG', undefined, nowMs);
  const funding = evaluateFundingConfirmation(makeFunding(nowMs), 'LONG', undefined, nowMs);
  const setup = buildResearchSetup({ technical, structure, riskRewardReference: 3 });
  const confluence = evaluateConfluence(technical, structure, 'LONG');
  const entryPrecision = evaluateEntryPrecision({
    candidateDirection: 'LONG',
    closedCandles: validClosedCandles,
    technical,
    structure,
    mtf,
    marketRegime,
    liquidityIntelligence,
    currentMarketPrice: latestClose,
    timeframe: '1h',
    nowMs,
  });
  const riskPlan = buildMultiTargetRiskPlan({
    direction: 'LONG',
    technical,
    structure,
    liquidityIntelligence,
    closedCandles: validClosedCandles,
    currentMarketPrice: latestClose,
    riskConfig: {
      minRiskReward: 1.5,
      maxEntryDeviationPct: 2.0,
      maxStopDistancePct: 12.0,
      requireStructuralTargets: false,
    },
    feeBpsPerSide: 5,
    spreadBps: 2,
    slippageBps: 3,
    nowMs,
  });

  // 1. Tampered upstream RSI / ADX / ATR values -> must FAIL independent indicator check
  const tamperedTech = runIndependentResearchVerification(
    {
      exchange: 'okx',
      exchangeSymbol: 'BTC-USDT-SWAP',
      timeframe: '1h',
      closedCandles: validClosedCandles,
      dataQuality,
      technical: {
        ...technical,
        momentum: {
          ...technical.momentum,
          rsi14: (technical.momentum.rsi14 ?? 50) + 12,
        },
      },
      structure,
      marketRegime,
      liquidityIntelligence,
      entryPrecision,
      mtf,
      liquidity,
      funding,
      setup,
      confluence,
      minRiskReward: 1.5,
      rawPrimaryCandles: primary,
      rawContract: makeContract(nowMs),
      rawOrderBook: makeOrderBook(latestClose, nowMs),
      rawFunding: makeFunding(nowMs),
      riskPlan,
    },
    nowMs
  );
  assert.equal(tamperedTech.overallStatus, 'FAIL');
  assert.equal(tamperedTech.signal_approved, false);
  assert.equal(tamperedTech.execution_enabled, false);
  assert.ok(
    (tamperedTech.extendedChecks ?? []).some((c) => c.label.toLowerCase().includes('indicator') && c.status === 'FAIL')
  );

  // 2. Contract exchange/symbol mismatch -> must FAIL Exchange Instrument Identity
  const mismatchedContract = runIndependentResearchVerification(
    {
      exchange: 'okx',
      exchangeSymbol: 'BTC-USDT-SWAP',
      timeframe: '1h',
      closedCandles: validClosedCandles,
      dataQuality,
      technical,
      structure,
      marketRegime,
      liquidityIntelligence,
      entryPrecision,
      mtf,
      liquidity,
      funding,
      setup,
      confluence,
      minRiskReward: 1.5,
      rawPrimaryCandles: primary,
      rawContract: { ...makeContract(nowMs), exchangeSymbol: 'ETH-USDT-SWAP' },
      rawOrderBook: makeOrderBook(latestClose, nowMs),
      rawFunding: makeFunding(nowMs),
      riskPlan,
    },
    nowMs
  );
  assert.equal(mismatchedContract.overallStatus, 'FAIL');
  assert.ok(
    (mismatchedContract.extendedChecks ?? []).some(
      (c) => c.label.toLowerCase().includes('instrument') && c.status === 'FAIL'
    )
  );

  // 3. Unclosed candle in rawPrimaryCandles -> must fail closed candle check
  const withForming = [
    ...primary,
    {
      ...primary[primary.length - 1],
      openTime: primary[primary.length - 1].openTime + TIMEFRAME_MS['1h'],
      closeTime: primary[primary.length - 1].closeTime + TIMEFRAME_MS['1h'],
      isClosed: false,
    },
  ];
  const unclosedCheck = runIndependentResearchVerification(
    {
      exchange: 'okx',
      exchangeSymbol: 'BTC-USDT-SWAP',
      timeframe: '1h',
      closedCandles: withForming,
      dataQuality,
      technical,
      structure,
      marketRegime,
      liquidityIntelligence,
      entryPrecision,
      mtf,
      liquidity,
      funding,
      setup,
      confluence,
      minRiskReward: 1.5,
      rawPrimaryCandles: withForming,
      rawContract: makeContract(nowMs),
      rawOrderBook: makeOrderBook(latestClose, nowMs),
      rawFunding: makeFunding(nowMs),
      riskPlan,
    },
    nowMs
  );
  assert.notEqual(unclosedCheck.overallStatus, 'PASS');
  assert.equal(unclosedCheck.signal_approved, false);
  assert.equal(unclosedCheck.execution_enabled, false);
});

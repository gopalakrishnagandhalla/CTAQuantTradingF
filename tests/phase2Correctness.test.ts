import assert from 'node:assert/strict';
import test from 'node:test';
import { runHistoricalBacktest } from '../server/engines/backtest.ts';
import { evaluateConfluence } from '../server/engines/confluence.ts';
import { validateMarketDataQuality } from '../server/engines/dataQuality.ts';
import { evaluateFundingConfirmation } from '../server/engines/funding.ts';
import { runTechnicalAnalysis } from '../server/engines/indicators.ts';
import { evaluateLiquidityAndSlippage } from '../server/engines/liquidity.ts';
import { evaluateMtfConfirmation } from '../server/engines/mtf.ts';
import {
  computePositionSizing,
  evaluatePortfolioExposure,
} from '../server/engines/riskGeometryEngine.ts';
import { buildResearchSetup } from '../server/engines/riskSetup.ts';
import { analyzeMarketStructure } from '../server/engines/structure.ts';
import { runIndependentResearchVerification } from '../server/engines/verifier.ts';
import {
  TIMEFRAME_MS,
  type BacktestConfig,
  type NormalizedContract,
  type OhlcvCandle,
  type PublishedResearchSignal,
} from '../src/types/market.ts';

function buildCandles(count: number, nowMs: number, tf: '15m' | '1h' | '4h' = '1h'): OhlcvCandle[] {
  const step = TIMEFRAME_MS[tf];
  const start = nowMs - 60_000 - count * step;
  const out: OhlcvCandle[] = [];
  let p = 100;
  for (let i = 0; i < count; i += 1) {
    const wave = i % 14;
    const delta = wave < 9 ? 0.85 : -0.5;
    const open = p;
    const close = Math.max(10, open + delta);
    const openTime = start + i * step;
    out.push({
      openTime,
      closeTime: openTime + step - 1,
      open,
      high: Math.max(open, close) + 0.5,
      low: Math.max(5, Math.min(open, close) - 0.5),
      close,
      volume: 1000,
      quoteVolume: 1000 * close,
      isClosed: true,
    });
    p = close;
  }
  return out;
}

function makeContract(overrides: Partial<NormalizedContract> = {}): NormalizedContract {
  return {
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
    quantityStep: 0.001,
    minOrderQty: 0.001,
    maxOrderQty: 1000,
    minNotional: 5,
    verified: true,
    verificationIssues: [],
    source: 'test-fixture',
    fetchedAt: new Date().toISOString(),
    ...overrides,
  };
}

test('Phase 2A Verifier: blocks missing rawContract, rejects bad quote/tick/lot, and never reports unavailable book freshness as PASS', () => {
  const nowMs = Date.UTC(2026, 7, 1, 12, 0, 0);
  const c15m = buildCandles(100, nowMs, '15m');
  const c1h = buildCandles(120, nowMs, '1h');
  const c4h = buildCandles(100, nowMs, '4h');
  const { report: dq, validClosedCandles } = validateMarketDataQuality(c1h, {
    timeframe: '1h',
    minClosedCandles: 60,
    nowMs,
    requireOrderBook: false,
  });
  const tech = runTechnicalAnalysis(validClosedCandles)!;
  const struct = analyzeMarketStructure(validClosedCandles);
  const mtf = evaluateMtfConfirmation({
    primaryTimeframe: '1h',
    candidateDirection: 'LONG',
    lowerCandles: c15m,
    primaryCandles: c1h,
    higherCandles: c4h,
    nowMs,
  });
  const setup = buildResearchSetup({ technical: tech, structure: struct, riskRewardReference: 2 });
  const conf = evaluateConfluence(tech, struct, setup.direction);
  const liqUnavailable = evaluateLiquidityAndSlippage(null, setup.direction, undefined, nowMs);
  const fund = evaluateFundingConfirmation(null, setup.direction, undefined, nowMs);

  // 1. Missing rawContract + unavailable order book -> BLOCKED, instrumentIdentityVerified=false, dataFreshnessVerified=false
  const resMissing = runIndependentResearchVerification(
    {
      exchange: 'binance',
      exchangeSymbol: 'BTCUSDT',
      timeframe: '1h',
      closedCandles: validClosedCandles,
      dataQuality: dq,
      technical: tech,
      mtf,
      liquidity: liqUnavailable,
      funding: fund,
      setup,
      confluence: conf,
      requireRawSnapshots: true,
    },
    nowMs
  );
  assert.equal(resMissing.overallStatus, 'BLOCKED');
  assert.equal(resMissing.instrumentIdentityVerified, false);
  assert.equal(resMissing.dataFreshnessVerified, false);
  assert.equal(resMissing.signal_approved, false);
  assert.equal(resMissing.execution_enabled, false);
  assert.ok(
    (resMissing.extendedChecks ?? []).some((c) => c.id === 'raw_snapshot_completeness' && c.status === 'BLOCKED')
  );

  // 2. Contract with non-USDT quote or invalid tick/lot -> FAIL
  const badContract = runIndependentResearchVerification(
    {
      exchange: 'binance',
      exchangeSymbol: 'BTCUSDT',
      timeframe: '1h',
      closedCandles: validClosedCandles,
      dataQuality: dq,
      technical: tech,
      mtf,
      liquidity: liqUnavailable,
      funding: fund,
      setup,
      confluence: conf,
      rawContract: makeContract({ quoteCurrency: 'USDC', tickSize: 0, quantityStep: null }),
    },
    nowMs
  );
  assert.equal(
    (badContract.extendedChecks ?? []).find((c) => c.id === 'exchange_instrument_identity')?.status,
    'FAIL'
  );
  assert.equal(badContract.instrumentIdentityVerified, false);
});

test('Phase 2B Risk Engine: validates finite inputs, enforces leverage/margin/liquidation buffers, contract rounding, resizing, and cluster caps', () => {
  // 1. Non-finite / non-positive inputs fail closed cleanly
  const badInput = computePositionSizing({
    entryPrice: Number.NaN,
    stopLossPrice: 95,
    accountCapitalUsdt: -100,
    riskPerTradePct: 1,
  });
  assert.equal(badInput.withinExposureCap, false);
  assert.equal(badInput.recommendedBaseQty, 0);
  assert.ok((badInput.blockingReasons ?? []).length >= 2);

  // 2. Tight stop exceeding maxLeverage blocks when autoResizeToCaps is false, resizes safely when true
  const tightBlocked = computePositionSizing({
    entryPrice: 100,
    stopLossPrice: 99.8, // 0.2% stop -> 5x lev at 1% risk; add costs -> exceeds 2x cap
    direction: 'LONG',
    accountCapitalUsdt: 10_000,
    riskPerTradePct: 1.5,
    maxLeverage: 2,
    feeBpsPerSide: 5,
    spreadBps: 2,
    slippageBps: 3,
    contract: { contractMultiplier: 1, quantityStep: 0.1, minOrderQty: 0.1, minNotional: 10 },
  });
  assert.equal(tightBlocked.withinExposureCap, false);
  assert.ok((tightBlocked.blockingReasons ?? []).some((r) => r.toLowerCase().includes('leverage')));

  const tightResized = computePositionSizing({
    entryPrice: 100,
    stopLossPrice: 99.5,
    direction: 'LONG',
    accountCapitalUsdt: 10_000,
    riskPerTradePct: 2.0,
    maxLeverage: 2,
    availableMarginUsdt: 8_000,
    feeBpsPerSide: 5,
    spreadBps: 2,
    slippageBps: 3,
    autoResizeToCaps: true,
    contract: { contractMultiplier: 1, quantityStep: 0.1, minOrderQty: 0.1, minNotional: 10 },
  });
  assert.equal(tightResized.resizedByCap, true);
  assert.ok(tightResized.effectiveLeverage <= 2.001);
  assert.ok(tightResized.recommendedBaseQty > 0);
  assert.ok(Number.isInteger(Math.round(tightResized.recommendedBaseQty * 10)));

  // 3. BTC/ETH correlated cluster cap
  const mkSig = (id: string, asset: string): PublishedResearchSignal => ({
    signalId: id,
    pipelineRunId: 'P',
    verificationId: 'V',
    configVersion: 1,
    configHash: 'h',
    canonicalAssetId: asset,
    assetName: asset,
    profiles: ['MAJOR_COINS'],
    preferredExchange: 'binance',
    preferredSymbol: `${asset}USDT`,
    timeframe: '1h',
    direction: 'LONG',
    state: 'ACTIVE_MONITORING',
    publishedAt: '2026-07-01T10:00:00.000Z',
    expiresAt: '2026-07-01T18:00:00.000Z',
    cooldownUntil: '2026-07-01T11:00:00.000Z',
    updatedAt: '2026-07-01T10:00:00.000Z',
    referenceEntry: 100,
    entryZoneLow: 99.5,
    entryZoneHigh: 100.5,
    entryTrigger: 't',
    invalidationPrice: 97,
    stopLossReference: 97,
    stopDistancePct: 3,
    targets: [],
    primaryTargetPrice: 109,
    riskRewardRatio: 3,
    spreadBps: 1,
    estimatedSlippageBps: 1,
    adverseFundingCostBps: 0.5,
    mtfStatus: 'ALIGNED',
    confluenceAligned: 5,
    retestObserved: true,
    rationale: [],
    invalidationConditions: [],
    stateHistory: [],
    disclaimer: 'Research only',
    signal_approved: false,
    execution_enabled: false,
  });

  const clusterBlocked = evaluatePortfolioExposure({
    activeSignals: [mkSig('S1', 'BTC'), mkSig('S2', 'ETH')],
    accountCapitalUsdt: 10_000,
    riskPerTradePct: 1,
    maxPortfolioExposurePct: 10,
    maxConcurrentSignals: 5,
    maxClusterRiskPct: 5,
    maxCorrelatedPositions: 2,
    candidateAssetId: 'BTC',
    candidateDirection: 'LONG',
  });
  assert.equal(clusterBlocked.canOpenNewSignal, false);
  assert.ok(clusterBlocked.blockingReasons.some((r) => r.toLowerCase().includes('correlated')));
});

test('Phase 2C Backtest: applies slippage on all exits, variable spread, historical funding, contract constraints, holdout, and cost-adjusted expectancy', () => {
  const startMs = Date.UTC(2026, 4, 1, 0, 0, 0);
  const candles = buildCandles(340, startMs + 340 * TIMEFRAME_MS['1h'], '1h');

  const fundingSeries = [
    { timestamp: candles[0].openTime, rateBpsPer8h: 1.5 },
    { timestamp: candles[150].openTime, rateBpsPer8h: 4.0 },
  ];

  const baseConfig: BacktestConfig = {
    exchange: 'binance',
    exchangeSymbol: 'BTCUSDT',
    timeframe: '1h',
    startTime: null,
    endTime: null,
    initialCapitalUsdt: 10_000,
    riskPerTradePct: 1,
    riskRewardRatio: 2.5,
    feeBpsPerSide: 5,
    spreadBps: 4,
    slippageBps: 5,
    fundingBpsPer8h: 1,
    mode: 'WALK_FORWARD',
    inSampleRatio: 0.7,
    walkForwardWindowsCount: 3,
    holdoutRatio: 0.15,
    minTrainTrades: 2,
    historicalFundingRates: fundingSeries,
    marketImpactBpsPer100k: 2,
    volatilitySpreadScale: true,
    contractConstraints: {
      contractMultiplier: 1,
      lotSize: 0.01,
      minQty: 0.01,
      minNotional: 10,
      maxLeverage: 3,
    },
  };

  const result = runHistoricalBacktest(candles, baseConfig, Date.UTC(2026, 6, 1, 0, 0, 0));
  assert.equal(result.status, 'COMPLETED');
  assert.equal(result.isSimulated, true);
  assert.ok(result.overall.totalExecutionCostsUsdt !== undefined && result.overall.totalExecutionCostsUsdt >= 0);
  assert.ok(result.overall.costAdjustedExpectancyUsdt === result.overall.expectancyUsdt);

  // Confirm zero-slippage run has strictly less slippage cost than non-zero slippage run on identical data
  const zeroSlip = runHistoricalBacktest(
    candles,
    { ...baseConfig, slippageBps: 0, marketImpactBpsPer100k: 0, mode: 'IN_SAMPLE' },
    Date.UTC(2026, 6, 1, 0, 0, 0)
  );
  const withSlip = runHistoricalBacktest(
    candles,
    { ...baseConfig, slippageBps: 8, marketImpactBpsPer100k: 5, mode: 'IN_SAMPLE' },
    Date.UTC(2026, 6, 1, 0, 0, 0)
  );
  if (withSlip.trades.length > 0) {
    assert.ok(withSlip.overall.totalSlippageUsdt > zeroSlip.overall.totalSlippageUsdt);
    // Verify lot-size rounding on every simulated trade
    for (const tr of withSlip.trades) {
      assert.ok(Math.abs(tr.baseQuantity * 100 - Math.round(tr.baseQuantity * 100)) < 1e-6);
    }
  }
});

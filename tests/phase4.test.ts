import assert from 'node:assert/strict';
import test from 'node:test';
import { runFullInstrumentAnalysis } from '../server/engines/analyzer.ts';
import { evaluateConfluence } from '../server/engines/confluence.ts';
import { validateMarketDataQuality } from '../server/engines/dataQuality.ts';
import { DEFAULT_FUNDING_CONFIG, evaluateFundingConfirmation } from '../server/engines/funding.ts';
import { runTechnicalAnalysis } from '../server/engines/indicators.ts';
import { DEFAULT_LIQUIDITY_CONFIG, evaluateLiquidityAndSlippage } from '../server/engines/liquidity.ts';
import { evaluateMtfConfirmation, MTF_STACKS } from '../server/engines/mtf.ts';
import { buildResearchSetup, validateRiskGeometryAndReward } from '../server/engines/riskSetup.ts';
import { analyzeMarketStructure } from '../server/engines/structure.ts';
import { runIndependentResearchVerification } from '../server/engines/verifier.ts';
import { resetProviderHealthForTests, setFetchImplementation } from '../server/providers/http.ts';
import { clearContractsCacheForTests } from '../server/providers/index.ts';
import {
  TIMEFRAME_MS,
  type FundingSnapshot,
  type OhlcvCandle,
  type OrderBookSnapshot,
  type PrimaryTimeframe,
  type Timeframe,
} from '../src/types/market.ts';

function makeTrendingCandles(
  count: number,
  timeframe: Timeframe,
  direction: 'UP' | 'DOWN',
  nowMs: number,
  options?: { includeForming?: boolean; volumeExpansion?: boolean }
): OhlcvCandle[] {
  const tfMs = TIMEFRAME_MS[timeframe];
  const includeForming = options?.includeForming ?? false;
  const closedCount = includeForming ? count - 1 : count;
  // Align last closed candle closeTime to nowMs - 10_000 so it is strictly closed and fresh
  const lastClosedOpen = nowMs - 10_000 - tfMs;
  const start = lastClosedOpen - (closedCount - 1) * tfMs;
  const candles: OhlcvCandle[] = [];
  let price = direction === 'UP' ? 100 : 400;

  for (let i = 0; i < count; i += 1) {
    const openTime = start + i * tfMs;
    const closeTime = openTime + tfMs;
    const phase = i % 10;
    const delta =
      direction === 'UP'
        ? i < 70
          ? phase < 6
            ? 2.0
            : -0.8
          : phase < 6
            ? 1.8
            : -2.5
        : i < 70
          ? phase < 6
            ? -2.0
            : 0.8
          : phase < 6
            ? -1.8
            : 2.5;
    const open = price;
    const close = Math.max(5, price + delta);
    const high = Math.max(open, close) + 0.5;
    const low = Math.max(1, Math.min(open, close) - 0.5);
    const isClosed = i < closedCount;
    const isLastClosed = i === closedCount - 1;
    const volume = options?.volumeExpansion && isLastClosed ? 3000 : 1000;
    const adjOpen =
      options?.volumeExpansion && isLastClosed
        ? direction === 'UP'
          ? Math.max(1, close - 0.8)
          : close + 0.8
        : open;
    const adjHigh =
      options?.volumeExpansion && isLastClosed
        ? direction === 'UP'
          ? close + 0.1
          : Math.max(adjOpen, close) + 0.2
        : high;
    const adjLow =
      options?.volumeExpansion && isLastClosed
        ? direction === 'UP'
          ? Math.max(1, Math.min(adjOpen, close) - 0.2)
          : Math.max(1, close - 0.1)
        : low;

    candles.push({
      openTime,
      closeTime,
      open: adjOpen,
      high: adjHigh,
      low: adjLow,
      close,
      volume,
      quoteVolume: volume * close,
      isClosed,
    });
    price = close;
  }
  return candles;
}

function makeFreshBook(mid: number, nowMs: number, overrides?: Partial<OrderBookSnapshot>): OrderBookSnapshot {
  const bid1 = Number((mid - 0.02).toFixed(4));
  const bid2 = Number((mid - 0.05).toFixed(4));
  const ask1 = Number((mid + 0.02).toFixed(4));
  const ask2 = Number((mid + 0.05).toFixed(4));
  return {
    exchange: 'bybit',
    exchangeSymbol: 'BTCUSDT',
    bids: [
      { price: bid1, rawQuantity: 100, baseQuantity: 100, quoteNotional: Number((bid1 * 100).toFixed(4)) },
      { price: bid2, rawQuantity: 100, baseQuantity: 100, quoteNotional: Number((bid2 * 100).toFixed(4)) },
    ],
    asks: [
      { price: ask1, rawQuantity: 100, baseQuantity: 100, quoteNotional: Number((ask1 * 100).toFixed(4)) },
      { price: ask2, rawQuantity: 100, baseQuantity: 100, quoteNotional: Number((ask2 * 100).toFixed(4)) },
    ],
    exchangeTimestamp: nowMs - 800,
    fetchedAt: new Date(nowMs).toISOString(),
    ageMs: 800,
    quantityUnit: 'BASE',
    contractMultiplier: 1,
    quantityNormalized: true,
    source: 'test',
    ...overrides,
  };
}

function makeFunding(rate: number | null, nowMs: number): FundingSnapshot {
  return {
    exchange: 'bybit',
    exchangeSymbol: 'BTCUSDT',
    fundingRate: rate,
    nextFundingTime: nowMs + 4 * 3600_000,
    fundingIntervalHours: 8,
    exchangeTimestamp: nowMs - 500,
    fetchedAt: new Date(nowMs).toISOString(),
    source: 'test',
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

// ============================================================================
// 1. MULTI-TIMEFRAME CONFIRMATION UNIT TESTS
// ============================================================================

test('Phase 4 MTF: verifies exact 5 timeframe stacks and exposes PASS/FAIL/BLOCKED/UNAVAILABLE', () => {
  const expectedStacks: Record<PrimaryTimeframe, { lower: Timeframe; primary: Timeframe; higher: Timeframe }> = {
    '5m': { lower: '3m', primary: '5m', higher: '15m' },
    '15m': { lower: '5m', primary: '15m', higher: '1h' },
    '1h': { lower: '15m', primary: '1h', higher: '4h' },
    '4h': { lower: '1h', primary: '4h', higher: '1d' },
    '1d': { lower: '4h', primary: '1d', higher: '1w' },
  };
  assert.deepEqual(MTF_STACKS, expectedStacks);

  const now = 1_770_000_000_000;

  // Aligned across every single primary timeframe stack
  for (const primaryTf of Object.keys(expectedStacks) as PrimaryTimeframe[]) {
    const stack = expectedStacks[primaryTf];
    const alignedLong = evaluateMtfConfirmation({
      primaryTimeframe: primaryTf,
      candidateDirection: 'LONG',
      lowerCandles: makeTrendingCandles(108, stack.lower, 'UP', now),
      primaryCandles: makeTrendingCandles(108, stack.primary, 'UP', now),
      higherCandles: makeTrendingCandles(108, stack.higher, 'UP', now),
      nowMs: now,
    });
    assert.equal(alignedLong.status, 'ALIGNED', `Expected ALIGNED for ${primaryTf}`);
    assert.equal(alignedLong.checkStatus, 'PASS');
    assert.equal(alignedLong.lower.timeframe, stack.lower);
    assert.equal(alignedLong.primary.timeframe, stack.primary);
    assert.equal(alignedLong.higher.timeframe, stack.higher);
    assert.equal(alignedLong.lower.alignmentStatus, 'PASS');
    assert.equal(alignedLong.primary.alignmentStatus, 'PASS');
    assert.equal(alignedLong.higher.alignmentStatus, 'PASS');
  }

  // Conflicting higher timeframe -> NOT_ALIGNED / FAIL
  const conflicting = evaluateMtfConfirmation({
    primaryTimeframe: '1h',
    candidateDirection: 'LONG',
    lowerCandles: makeTrendingCandles(108, '15m', 'UP', now),
    primaryCandles: makeTrendingCandles(108, '1h', 'UP', now),
    higherCandles: makeTrendingCandles(108, '4h', 'DOWN', now),
    nowMs: now,
  });
  assert.equal(conflicting.status, 'NOT_ALIGNED');
  assert.equal(conflicting.checkStatus, 'FAIL');
  assert.equal(conflicting.lower.alignmentStatus, 'PASS');
  assert.equal(conflicting.primary.alignmentStatus, 'PASS');
  assert.equal(conflicting.higher.alignmentStatus, 'FAIL');

  // Stale lower timeframe -> BLOCKED
  const staleLower = makeTrendingCandles(80, '15m', 'UP', now - 2 * 3600_000);
  const blockedStale = evaluateMtfConfirmation({
    primaryTimeframe: '1h',
    candidateDirection: 'LONG',
    lowerCandles: staleLower,
    primaryCandles: makeTrendingCandles(80, '1h', 'UP', now),
    higherCandles: makeTrendingCandles(80, '4h', 'UP', now),
    nowMs: now,
  });
  assert.equal(blockedStale.status, 'BLOCKED');
  assert.equal(blockedStale.checkStatus, 'BLOCKED');
  assert.equal(blockedStale.lower.alignmentStatus, 'BLOCKED');

  // NONE candidate direction -> UNAVAILABLE
  const noneDir = evaluateMtfConfirmation({
    primaryTimeframe: '15m',
    candidateDirection: 'NONE',
    lowerCandles: makeTrendingCandles(80, '5m', 'UP', now),
    primaryCandles: makeTrendingCandles(80, '15m', 'UP', now),
    higherCandles: makeTrendingCandles(80, '1h', 'UP', now),
    nowMs: now,
  });
  assert.equal(noneDir.checkStatus, 'UNAVAILABLE');
  assert.equal(noneDir.lower.alignmentStatus, 'UNAVAILABLE');
  assert.equal(noneDir.primary.alignmentStatus, 'UNAVAILABLE');
  assert.equal(noneDir.higher.alignmentStatus, 'UNAVAILABLE');
});

// ============================================================================
// 2. LIQUIDITY & SLIPPAGE SIMULATION UNIT TESTS
// ============================================================================

test('Phase 4 Liquidity & Slippage: exact defaults, multi-level VWAP, stale book, unconverted contracts, NONE side', () => {
  assert.deepEqual(DEFAULT_LIQUIDITY_CONFIG, {
    testNotionalUsdt: 1000,
    maxSpreadBps: 8,
    maxSlippageBps: 10,
    minVisibleDepthUsdt: 10000,
    maxOrderBookAgeSec: 5,
  });

  const now = 1_770_000_000_000;

  // Multi-level VWAP calculation test:
  // Mid = 100.00. Best bid 99.98, best ask 100.02 -> spread = 0.04 -> 4 bps (PASS <= 8)
  // Ask level 1: 100.02 * 5 = 500.10 USDT; Ask level 2: 100.06 * 100 = 10006 USDT
  // For 1000 USDT test notional: 500.10 @ 100.02 (5 base) + 499.90 @ 100.06 (4.9960024 base) -> 2 levels consumed
  const multiLevelBook: OrderBookSnapshot = {
    exchange: 'binance',
    exchangeSymbol: 'BTCUSDT',
    bids: [
      { price: 99.98, rawQuantity: 60, baseQuantity: 60, quoteNotional: 5998.8 },
      { price: 99.94, rawQuantity: 60, baseQuantity: 60, quoteNotional: 5996.4 },
    ],
    asks: [
      { price: 100.02, rawQuantity: 5, baseQuantity: 5, quoteNotional: 500.1 },
      { price: 100.06, rawQuantity: 100, baseQuantity: 100, quoteNotional: 10006 },
    ],
    exchangeTimestamp: now - 1200,
    fetchedAt: new Date(now).toISOString(),
    ageMs: 1200,
    quantityUnit: 'BASE',
    contractMultiplier: 1,
    quantityNormalized: true,
    source: 'test',
  };

  const longRes = evaluateLiquidityAndSlippage(multiLevelBook, 'LONG', DEFAULT_LIQUIDITY_CONFIG, now);
  assert.equal(longRes.status, 'PASS');
  assert.equal(longRes.evaluatedSide, 'ASKS');
  assert.equal(longRes.levelsConsumed, 2);
  const expectedBase = 500.1 / 100.02 + 499.9 / 100.06;
  const expectedVwap = 1000 / expectedBase;
  assert.ok(Math.abs((longRes.estimatedVwap ?? 0) - expectedVwap) < 1e-6);
  const expectedSlipBps = ((expectedVwap - 100) / 100) * 10000;
  assert.ok(Math.abs((longRes.estimatedSlippageBps ?? 0) - expectedSlipBps) < 1e-4);

  // Stale order book (> 5s old) -> freshness FAIL, overall FAIL
  const staleBook = makeFreshBook(100, now, { exchangeTimestamp: now - 8500, ageMs: 8500 });
  const staleRes = evaluateLiquidityAndSlippage(staleBook, 'LONG', DEFAULT_LIQUIDITY_CONFIG, now);
  assert.equal(staleRes.checks.freshness, 'FAIL');
  assert.equal(staleRes.status, 'FAIL');

  // Missing order book timestamp -> freshness BLOCKED, overall BLOCKED
  const noTsBook = makeFreshBook(100, now, { exchangeTimestamp: null, ageMs: null });
  const noTsRes = evaluateLiquidityAndSlippage(noTsBook, 'LONG', DEFAULT_LIQUIDITY_CONFIG, now);
  assert.equal(noTsRes.checks.freshness, 'BLOCKED');
  assert.equal(noTsRes.status, 'BLOCKED');

  // Unconverted OKX contract quantity (rawQuantity=100 contracts, mult=0.01, but someone forgot to multiply!)
  const unconvertedContractBook: OrderBookSnapshot = {
    exchange: 'okx',
    exchangeSymbol: 'BTC-USDT-SWAP',
    bids: [{ price: 99.98, rawQuantity: 100, baseQuantity: 100, quoteNotional: 9998 }],
    asks: [{ price: 100.02, rawQuantity: 100, baseQuantity: 100, quoteNotional: 10002 }],
    exchangeTimestamp: now - 500,
    fetchedAt: new Date(now).toISOString(),
    ageMs: 500,
    quantityUnit: 'CONTRACT',
    contractMultiplier: 0.01, // expected base is 1.0, not 100!
    quantityNormalized: true, // even if upstream lied and set true!
    source: 'test',
  };
  const unconvertedRes = evaluateLiquidityAndSlippage(unconvertedContractBook, 'LONG', DEFAULT_LIQUIDITY_CONFIG, now);
  assert.equal(unconvertedRes.status, 'BLOCKED');
  assert.equal(unconvertedRes.checks.quantityNormalization, 'BLOCKED');
  assert.equal(unconvertedRes.visibleDepthUsdt, null);
  assert.equal(unconvertedRes.estimatedSlippageBps, null);

  // Candidate direction NONE -> top-of-book evaluated, directional depth & slippage UNAVAILABLE (never false PASS)
  const noneRes = evaluateLiquidityAndSlippage(multiLevelBook, 'NONE', DEFAULT_LIQUIDITY_CONFIG, now);
  assert.equal(noneRes.evaluatedSide, 'NONE');
  assert.equal(noneRes.checks.spread, 'PASS');
  assert.equal(noneRes.checks.freshness, 'PASS');
  assert.equal(noneRes.checks.visibleDepth, 'UNAVAILABLE');
  assert.equal(noneRes.checks.slippage, 'UNAVAILABLE');
  assert.equal(noneRes.status, 'UNAVAILABLE');
});

// ============================================================================
// 3. FUNDING CONFIRMATION UNIT TESTS
// ============================================================================

test('Phase 4 Funding: directional adverse cost, default 5 bps threshold, unavailable/missing BLOCKED', () => {
  assert.equal(DEFAULT_FUNDING_CONFIG.maxAdverseFundingBps, 5);
  const now = 1_770_000_000_000;

  // Negative funding (-0.0007 = -7 bps): favorable for LONG (PASS), adverse for SHORT (FAIL)
  const negFunding = makeFunding(-0.0007, now);
  const longNeg = evaluateFundingConfirmation(negFunding, 'LONG', DEFAULT_FUNDING_CONFIG, now);
  assert.equal(longNeg.status, 'PASS');
  assert.equal(longNeg.adverseFundingCostBps, 0);

  const shortNeg = evaluateFundingConfirmation(negFunding, 'SHORT', DEFAULT_FUNDING_CONFIG, now);
  assert.equal(shortNeg.status, 'FAIL');
  assert.ok(Math.abs((shortNeg.adverseFundingCostBps ?? 0) - 7) < 1e-6);

  // Missing / null funding rate -> BLOCKED
  const nullRate = evaluateFundingConfirmation(makeFunding(null, now), 'LONG', DEFAULT_FUNDING_CONFIG, now);
  assert.equal(nullRate.status, 'BLOCKED');

  const nullSnap = evaluateFundingConfirmation(null, 'SHORT', DEFAULT_FUNDING_CONFIG, now);
  assert.equal(nullSnap.status, 'BLOCKED');

  // NONE candidate direction -> UNAVAILABLE
  const noneFund = evaluateFundingConfirmation(negFunding, 'NONE', DEFAULT_FUNDING_CONFIG, now);
  assert.equal(noneFund.status, 'UNAVAILABLE');
});

// ============================================================================
// 4. RISK GEOMETRY & RISK-REWARD VALIDATION UNIT TESTS
// ============================================================================

test('Phase 4 Risk Geometry & R:R: valid LONG/SHORT, out-of-range RR, missing structure, invalid ordering', () => {
  const now = 1_770_000_000_000;
  const upCandles = makeTrendingCandles(108, '1h', 'UP', now);
  const downCandles = makeTrendingCandles(108, '1h', 'DOWN', now);

  const upTech = runTechnicalAnalysis(upCandles)!;
  const upStruct = analyzeMarketStructure(upCandles);
  const downTech = runTechnicalAnalysis(downCandles)!;
  const downStruct = analyzeMarketStructure(downCandles);

  // Valid LONG setup with default 1:3 RR
  const longSetup = buildResearchSetup({ technical: upTech, structure: upStruct });
  assert.equal(longSetup.status, 'PASS');
  assert.equal(longSetup.geometryStatus, 'PASS');
  assert.equal(longSetup.riskRewardStatus, 'PASS');
  assert.equal(longSetup.direction, 'LONG');
  assert.ok(Math.abs((longSetup.riskRewardRatio ?? 0) - 3) < 1e-6);

  // Valid SHORT setup with configured 1:5 RR
  const shortSetup = buildResearchSetup({ technical: downTech, structure: downStruct, riskRewardReference: 5 });
  assert.equal(shortSetup.status, 'PASS');
  assert.equal(shortSetup.geometryStatus, 'PASS');
  assert.equal(shortSetup.riskRewardStatus, 'PASS');
  assert.equal(shortSetup.direction, 'SHORT');
  assert.ok(Math.abs((shortSetup.riskRewardRatio ?? 0) - 5) < 1e-6);

  // Out-of-range RR (e.g. 0.5 or 6) -> fails closed
  const badRr = buildResearchSetup({ technical: upTech, structure: upStruct, riskRewardReference: 6 });
  assert.equal(badRr.status, 'FAIL');
  assert.equal(badRr.riskRewardStatus, 'FAIL');
  assert.equal(badRr.exists, false);

  // Conflicting trend & structure -> UNAVAILABLE (never forces setup)
  const mixedSetup = buildResearchSetup({ technical: upTech, structure: downStruct });
  assert.equal(mixedSetup.status, 'UNAVAILABLE');
  assert.equal(mixedSetup.geometryStatus, 'UNAVAILABLE');
  assert.equal(mixedSetup.exists, false);

  // Missing technical/structure -> BLOCKED
  const blockedSetup = buildResearchSetup({ technical: null, structure: null });
  assert.equal(blockedSetup.status, 'BLOCKED');
  assert.equal(blockedSetup.geometryStatus, 'BLOCKED');

  // Standalone geometry validator rejects inverted stops / negative targets / under-target RR
  const invertedLong = validateRiskGeometryAndReward({
    direction: 'LONG',
    referenceEntry: 100,
    stopLossReference: 105, // stop above entry!
    targetReference: 120,
    requiredRiskReward: 3,
  });
  assert.equal(invertedLong.geometryStatus, 'FAIL');
  assert.equal(invertedLong.validGeometry, false);

  const lowRr = validateRiskGeometryAndReward({
    direction: 'LONG',
    referenceEntry: 100,
    stopLossReference: 95,
    targetReference: 110, // RR = 2.0 < 3.0
    requiredRiskReward: 3,
  });
  assert.equal(lowRr.geometryStatus, 'PASS');
  assert.equal(lowRr.riskRewardStatus, 'FAIL');
});

// ============================================================================
// 5. INDEPENDENT DETERMINISTIC VERIFIER (FULL PASS + TAMPER DETECTION)
// ============================================================================

test('Phase 4 Verifier: passes all 13 checks when valid, independently catches tampered upstream modules, never approves', () => {
  const now = 1_770_000_000_000;
  const c15m = makeTrendingCandles(108, '15m', 'UP', now, { volumeExpansion: true });
  const c1h = makeTrendingCandles(108, '1h', 'UP', now, { volumeExpansion: true });
  const c4h = makeTrendingCandles(108, '4h', 'UP', now, { volumeExpansion: true });

  const { report: dq, validClosedCandles } = validateMarketDataQuality(c1h, { timeframe: '1h', nowMs: now });
  const tech = runTechnicalAnalysis(validClosedCandles)!;
  const struct = analyzeMarketStructure(validClosedCandles);
  const setup = buildResearchSetup({ technical: tech, structure: struct, riskRewardReference: 3 });
  assert.equal(setup.status, 'PASS');

  const mtf = evaluateMtfConfirmation({
    primaryTimeframe: '1h',
    candidateDirection: setup.direction,
    lowerCandles: c15m,
    primaryCandles: c1h,
    higherCandles: c4h,
    nowMs: now,
  });
  const book = makeFreshBook(tech.latestClose, now);
  const liq = evaluateLiquidityAndSlippage(book, setup.direction, DEFAULT_LIQUIDITY_CONFIG, now);
  const fundingSnap = makeFunding(0.0001, now); // +1 bps <= 5 bps
  const fund = evaluateFundingConfirmation(fundingSnap, setup.direction, DEFAULT_FUNDING_CONFIG, now);
  const conf = evaluateConfluence(tech, struct, setup.direction);

  const baseSnapshot = {
    exchange: 'bybit',
    exchangeSymbol: 'BTCUSDT',
    timeframe: '1h' as PrimaryTimeframe,
    closedCandles: validClosedCandles,
    dataQuality: dq,
    technical: tech,
    mtf,
    liquidity: liq,
    funding: fund,
    setup,
    confluence: conf,
    minRiskReward: 3,
    rawPrimaryCandles: c1h,
    rawContract: {
      exchange: 'bybit' as const,
      exchangeSymbol: 'BTCUSDT',
      canonicalAssetId: 'BTC',
      baseCurrency: 'BTC',
      quoteCurrency: 'USDT',
      settlementCurrency: 'USDT',
      contractType: 'PERPETUAL' as const,
      active: true,
      contractMultiplier: 1,
      contractValueCurrency: 'BTC',
      quantityUnit: 'BASE' as const,
      quantityNormalized: true,
      tickSize: 0.1,
      quantityStep: 0.001,
      minOrderQty: 0.001,
      maxOrderQty: 1000,
      minNotional: 5,
      verified: true,
      verificationIssues: [],
      source: 'test-fixture',
      fetchedAt: new Date(now).toISOString(),
    },
    rawMtfCandles: { lower: c15m, primary: c1h, higher: c4h },
    rawOrderBook: book,
    rawFunding: fundingSnap,
    liquidityConfig: DEFAULT_LIQUIDITY_CONFIG,
    fundingConfig: DEFAULT_FUNDING_CONFIG,
  };

  // A. All 13 checks PASS, yet signal_approved MUST remain false and execution_enabled MUST remain false
  const cleanResult = runIndependentResearchVerification(baseSnapshot, now);
  assert.equal(cleanResult.checks.length, 13);
  assert.equal(cleanResult.overallStatus, 'PASS', `Unexpected failures: ${cleanResult.rejectionReasons.join(' | ')}`);
  assert.equal(cleanResult.signal_approved, false);
  assert.equal(cleanResult.execution_enabled, false);

  // B. Tamper: upstream liquidity claims PASS, but raw order book is stale (15s old) -> Check 10 MUST FAIL
  const staleRawBook = makeFreshBook(tech.latestClose, now, { exchangeTimestamp: now - 15_000, ageMs: 15_000 });
  const staleTamper = runIndependentResearchVerification({ ...baseSnapshot, rawOrderBook: staleRawBook }, now);
  assert.equal(staleTamper.checks.find((c) => c.id === 'orderbook_freshness')?.status, 'FAIL');
  assert.equal(staleTamper.overallStatus, 'FAIL');
  assert.equal(staleTamper.signal_approved, false);

  // C. Tamper: upstream liquidity claims PASS, but raw order book has unconverted contract quantities -> Check 7 MUST BLOCK
  const unconvertedRawBook = makeFreshBook(tech.latestClose, now, {
    quantityUnit: 'CONTRACT',
    contractMultiplier: null,
    quantityNormalized: false,
  });
  const unconvTamper = runIndependentResearchVerification({ ...baseSnapshot, rawOrderBook: unconvertedRawBook }, now);
  assert.equal(unconvTamper.checks.find((c) => c.id === 'orderbook_quantity_normalization')?.status, 'BLOCKED');
  assert.equal(unconvTamper.overallStatus, 'BLOCKED');
  assert.equal(unconvTamper.signal_approved, false);

  // D. Tamper: upstream funding claims PASS, but raw funding is unavailable (null) -> Check 12 MUST BLOCK
  const missingFundTamper = runIndependentResearchVerification({ ...baseSnapshot, rawFunding: null }, now);
  assert.equal(missingFundTamper.checks.find((c) => c.id === 'funding_cost_threshold')?.status, 'BLOCKED');
  assert.equal(missingFundTamper.overallStatus, 'BLOCKED');
  assert.equal(missingFundTamper.signal_approved, false);

  // E. 4H is optional context on 1h scans (does NOT fail Check 6); conflicting 15M confirmation MUST FAIL Check 6
  const optionalOpposing4hMtf = {
    lower: c15m,
    primary: c1h,
    higher: makeTrendingCandles(100, '4h', 'DOWN', now),
  };
  const mtfOptional4h = runIndependentResearchVerification({ ...baseSnapshot, rawMtfCandles: optionalOpposing4hMtf }, now);
  assert.equal(mtfOptional4h.checks.find((c) => c.id === 'mtf_alignment')?.status, 'PASS');
  assert.equal(mtfOptional4h.signal_approved, false);

  const conflictingRawMtf = {
    lower: makeTrendingCandles(100, '15m', 'DOWN', now),
    primary: c1h,
    higher: c4h,
  };
  const mtfTamper = runIndependentResearchVerification({ ...baseSnapshot, rawMtfCandles: conflictingRawMtf }, now);
  assert.equal(mtfTamper.checks.find((c) => c.id === 'mtf_alignment')?.status, 'FAIL');
  assert.equal(mtfTamper.overallStatus, 'FAIL');
  assert.equal(mtfTamper.signal_approved, false);

  // F. Tamper: upstream dataQuality claims passed=true, but rawPrimaryCandles has gap -> Check 4 MUST BLOCK
  const gappedRaw = [...c1h];
  gappedRaw.splice(30, 3);
  const dqTamper = runIndependentResearchVerification({ ...baseSnapshot, rawPrimaryCandles: gappedRaw }, now);
  assert.equal(dqTamper.checks.find((c) => c.id === 'primary_data_quality')?.status, 'BLOCKED');
  assert.equal(dqTamper.overallStatus, 'BLOCKED');
  assert.equal(dqTamper.signal_approved, false);

  // G. Tamper: upstream confluence summary lies (reports 6 aligned, 0 conflicts when a factor conflicts) -> Check 13 MUST FAIL
  const tamperedConf = {
    ...conf,
    factors: conf.factors.map((f, idx) =>
      idx === 2 ? { ...f, bullishAligned: false, bearishAligned: true, conflict: true } : f
    ),
    alignedFactors: 6,
    conflictingFactors: 0,
  };
  const confTamper = runIndependentResearchVerification({ ...baseSnapshot, confluence: tamperedConf }, now);
  assert.equal(confTamper.checks.find((c) => c.id === 'confluence_conditions')?.status, 'FAIL');
  assert.equal(confTamper.signal_approved, false);
});

// ============================================================================
// 6. FULL PIPELINE INTEGRATION TESTS (runFullInstrumentAnalysis via mocked HTTP)
// ============================================================================

function toBybitKlines(candles: OhlcvCandle[]): string[][] {
  // Bybit returns reverse chronological: [startTime, open, high, low, close, volume, turnover]
  return [...candles]
    .reverse()
    .map((c) => [
      String(c.openTime),
      String(c.open),
      String(c.high),
      String(c.low),
      String(c.close),
      String(c.volume),
      String(c.quoteVolume ?? c.volume * c.close),
    ]);
}

function toOkxKlines(candles: OhlcvCandle[]): string[][] {
  // OKX returns reverse chronological: [ts, o, h, l, c, vol, volCcy, volCcyQuote, confirm]
  return [...candles]
    .reverse()
    .map((c) => [
      String(c.openTime),
      String(c.open),
      String(c.high),
      String(c.low),
      String(c.close),
      String(c.volume),
      String(c.volume),
      String(c.quoteVolume ?? c.volume * c.close),
      c.isClosed ? '1' : '0',
    ]);
}

test('Phase 4 Integration: runFullInstrumentAnalysis handles healthy run, invalid candles, stale book, conflicting MTF, unavailable funding, and unconverted OKX contracts', async () => {
  try {
    // --- Scenario A: Healthy end-to-end Bybit 1h run -> all 13 checks PASS, signal_approved=false ---
    {
      resetProviderHealthForTests();
      clearContractsCacheForTests();
      const now = Date.now();
      const c15m = makeTrendingCandles(108, '15m', 'UP', now, { volumeExpansion: true });
      const c1h = makeTrendingCandles(108, '1h', 'UP', now, { volumeExpansion: true });
      const c4h = makeTrendingCandles(108, '4h', 'UP', now, { volumeExpansion: true });
      const lastClose = c1h[c1h.length - 1].close;

      setFetchImplementation(async (input) => {
        const url = String(input);
        if (url.includes('instruments-info')) {
          return jsonResponse({
            retCode: 0,
            result: {
              list: [
                {
                  symbol: 'BTCUSDT',
                  baseCoin: 'BTC',
                  quoteCoin: 'USDT',
                  settleCoin: 'USDT',
                  contractType: 'LinearPerpetual',
                  status: 'Trading',
                  priceFilter: { tickSize: '0.1' },
                  lotSizeFilter: { qtyStep: '0.001', minOrderQty: '0.001', maxOrderQty: '100', minNotionalValue: '5' },
                },
              ],
            },
          });
        }
        if (url.includes('/v5/market/tickers')) {
          return jsonResponse({
            retCode: 0,
            time: Date.now(),
            result: {
              list: [
                {
                  symbol: 'BTCUSDT',
                  lastPrice: String(lastClose),
                  bid1Price: String(lastClose - 0.02),
                  ask1Price: String(lastClose + 0.02),
                  volume24h: '5000',
                  turnover24h: String(5000 * lastClose),
                  markPrice: String(lastClose),
                  indexPrice: String(lastClose),
                  fundingRate: '0.0001',
                  nextFundingTime: String(Date.now() + 3600_000),
                  openInterest: '12000',
                  openInterestValue: String(12000 * lastClose),
                },
              ],
            },
          });
        }
        if (url.includes('/v5/market/orderbook')) {
          return jsonResponse({
            retCode: 0,
            result: {
              ts: Date.now() - 300,
              b: [[String(lastClose - 0.02), '120']],
              a: [[String(lastClose + 0.02), '120']],
            },
          });
        }
        if (url.includes('/v5/market/kline')) {
          const interval = new URL(url).searchParams.get('interval');
          const list =
            interval === '15' ? toBybitKlines(c15m) : interval === '240' ? toBybitKlines(c4h) : toBybitKlines(c1h);
          return jsonResponse({ retCode: 0, result: { list } });
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const report = await runFullInstrumentAnalysis({
        exchange: 'bybit',
        exchangeSymbol: 'BTCUSDT',
        timeframe: '1h',
        riskRewardReference: 3,
      });

      assert.equal(report.dataQuality.passed, true);
      assert.equal(report.mtf.status, 'ALIGNED');
      assert.equal(report.mtf.checkStatus, 'PASS');
      assert.equal(report.liquidity.status, 'PASS');
      assert.equal(report.funding.status, 'PASS');
      assert.equal(report.setup.status, 'PASS');
      assert.equal(report.verification.overallStatus, 'PASS', report.verification.rejectionReasons.join(' | '));
      assert.equal(report.verification.signal_approved, false);
      assert.equal(report.verification.execution_enabled, false);
    }

    // --- Scenario B: Invalid primary candle data + Stale order book + Conflicting MTF ---
    {
      resetProviderHealthForTests();
      clearContractsCacheForTests();
      const now = Date.now();
      const c15m = makeTrendingCandles(110, '15m', 'UP', now, { volumeExpansion: true });
      const c1hCorrupted = makeTrendingCandles(110, '1h', 'UP', now, { volumeExpansion: true });
      c1hCorrupted[40] = { ...c1hCorrupted[40], high: c1hCorrupted[40].low - 5 }; // invalid OHLC!
      const c4hConflict = makeTrendingCandles(110, '4h', 'DOWN', now);
      const lastClose = c1hCorrupted[c1hCorrupted.length - 1].close;

      setFetchImplementation(async (input) => {
        const url = String(input);
        if (url.includes('instruments-info')) {
          return jsonResponse({
            retCode: 0,
            result: {
              list: [
                {
                  symbol: 'BTCUSDT',
                  baseCoin: 'BTC',
                  quoteCoin: 'USDT',
                  settleCoin: 'USDT',
                  contractType: 'LinearPerpetual',
                  status: 'Trading',
                  priceFilter: { tickSize: '0.1' },
                  lotSizeFilter: { qtyStep: '0.001', minOrderQty: '0.001', maxOrderQty: '100', minNotionalValue: '5' },
                },
              ],
            },
          });
        }
        if (url.includes('/v5/market/tickers')) {
          return jsonResponse({
            retCode: 0,
            time: Date.now(),
            result: {
              list: [
                {
                  symbol: 'BTCUSDT',
                  lastPrice: String(lastClose),
                  bid1Price: String(lastClose - 0.02),
                  ask1Price: String(lastClose + 0.02),
                  volume24h: '5000',
                  turnover24h: String(5000 * lastClose),
                  markPrice: String(lastClose),
                  indexPrice: String(lastClose),
                  fundingRate: '0.0001',
                  nextFundingTime: String(Date.now() + 3600_000),
                },
              ],
            },
          });
        }
        if (url.includes('/v5/market/orderbook')) {
          return jsonResponse({
            retCode: 0,
            result: {
              ts: Date.now() - 12_000, // STALE (12s > 5s)
              b: [[String(lastClose - 0.02), '120']],
              a: [[String(lastClose + 0.02), '120']],
            },
          });
        }
        if (url.includes('/v5/market/kline')) {
          const interval = new URL(url).searchParams.get('interval');
          const list =
            interval === '15'
              ? toBybitKlines(c15m)
              : interval === '240'
                ? toBybitKlines(c4hConflict)
                : toBybitKlines(c1hCorrupted);
          return jsonResponse({ retCode: 0, result: { list } });
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const report = await runFullInstrumentAnalysis({
        exchange: 'bybit',
        exchangeSymbol: 'BTCUSDT',
        timeframe: '1h',
      });

      assert.equal(report.dataQuality.passed, false);
      assert.equal(report.technical, null);
      assert.equal(report.structure, null);
      assert.equal(report.setup.status, 'BLOCKED');
      assert.equal(report.liquidity.checks.freshness, 'FAIL');
      assert.equal(report.verification.overallStatus, 'BLOCKED');
      assert.equal(report.verification.checks.find((c) => c.id === 'primary_data_quality')?.status, 'BLOCKED');
      assert.equal(report.verification.checks.find((c) => c.id === 'orderbook_freshness')?.status, 'FAIL');
      assert.equal(report.verification.signal_approved, false);
      assert.equal(report.verification.execution_enabled, false);
    }

    // --- Scenario C: Conflicting 15m confirmation vs 1h primary on valid data -> MTF FAIL ---
    {
      resetProviderHealthForTests();
      clearContractsCacheForTests();
      const now = Date.now();
      const c15mDown = makeTrendingCandles(108, '15m', 'DOWN', now, { volumeExpansion: true });
      const c1h = makeTrendingCandles(108, '1h', 'UP', now, { volumeExpansion: true });
      const c4hUp = makeTrendingCandles(108, '4h', 'UP', now);
      const lastClose = c1h[c1h.length - 1].close;

      setFetchImplementation(async (input) => {
        const url = String(input);
        if (url.includes('instruments-info')) {
          return jsonResponse({
            retCode: 0,
            result: {
              list: [
                {
                  symbol: 'BTCUSDT',
                  baseCoin: 'BTC',
                  quoteCoin: 'USDT',
                  settleCoin: 'USDT',
                  contractType: 'LinearPerpetual',
                  status: 'Trading',
                  priceFilter: { tickSize: '0.1' },
                  lotSizeFilter: { qtyStep: '0.001', minOrderQty: '0.001', maxOrderQty: '100', minNotionalValue: '5' },
                },
              ],
            },
          });
        }
        if (url.includes('/v5/market/tickers')) {
          return jsonResponse({
            retCode: 0,
            time: Date.now(),
            result: {
              list: [
                {
                  symbol: 'BTCUSDT',
                  lastPrice: String(lastClose),
                  bid1Price: String(lastClose - 0.02),
                  ask1Price: String(lastClose + 0.02),
                  volume24h: '5000',
                  turnover24h: String(5000 * lastClose),
                  fundingRate: '0.0001',
                  nextFundingTime: String(Date.now() + 3600_000),
                },
              ],
            },
          });
        }
        if (url.includes('/v5/market/orderbook')) {
          return jsonResponse({
            retCode: 0,
            result: {
              ts: Date.now() - 400,
              b: [[String(lastClose - 0.02), '120']],
              a: [[String(lastClose + 0.02), '120']],
            },
          });
        }
        if (url.includes('/v5/market/kline')) {
          const interval = new URL(url).searchParams.get('interval');
          const list =
            interval === '15' ? toBybitKlines(c15mDown) : interval === '240' ? toBybitKlines(c4hUp) : toBybitKlines(c1h);
          return jsonResponse({ retCode: 0, result: { list } });
        }
        throw new Error(`Unexpected URL: ${url}`);
      });

      const report = await runFullInstrumentAnalysis({
        exchange: 'bybit',
        exchangeSymbol: 'BTCUSDT',
        timeframe: '1h',
      });

      assert.equal(report.mtf.status, 'NOT_ALIGNED');
      assert.equal(report.mtf.checkStatus, 'FAIL');
      assert.equal(report.mtf.lower.alignmentStatus, 'FAIL');
      assert.equal(report.verification.checks.find((c) => c.id === 'mtf_alignment')?.status, 'FAIL');
      assert.equal(report.verification.overallStatus, 'FAIL');
      assert.equal(report.verification.signal_approved, false);
    }

    // --- Scenario D: OKX unconverted contract quantities (missing ctVal) + unavailable funding (HTTP 500) ---
    {
      resetProviderHealthForTests();
      clearContractsCacheForTests();
      const now = Date.now();
      const c15m = makeTrendingCandles(110, '15m', 'UP', now, { volumeExpansion: true });
      const c1h = makeTrendingCandles(110, '1h', 'UP', now, { volumeExpansion: true });
      const c4h = makeTrendingCandles(110, '4h', 'UP', now, { volumeExpansion: true });
      const lastClose = c1h[c1h.length - 1].close;

      setFetchImplementation(async (input) => {
        const url = String(input);
        if (url.includes('/api/v5/public/instruments')) {
          return jsonResponse({
            code: '0',
            data: [
              {
                instId: 'BTC-USDT-SWAP',
                instType: 'SWAP',
                ctType: 'linear',
                settleCcy: 'USDT',
                state: 'live',
                ctVal: '', // Missing contract multiplier -> MUST fail closed!
                ctMult: '1',
                ctValCcy: 'BTC',
                tickSz: '0.1',
                lotSz: '1',
                minSz: '1',
              },
            ],
          });
        }
        if (url.includes('/api/v5/market/ticker')) {
          return jsonResponse({
            code: '0',
            data: [
              {
                instId: 'BTC-USDT-SWAP',
                last: String(lastClose),
                bidPx: String(lastClose - 0.02),
                askPx: String(lastClose + 0.02),
                vol24h: '5000',
                volCcy24h: '500',
                ts: String(Date.now()),
              },
            ],
          });
        }
        if (url.includes('/api/v5/public/funding-rate')) {
          return jsonResponse({ code: '50000', msg: 'Funding service unavailable' }, 500);
        }
        if (url.includes('/api/v5/public/open-interest')) {
          return jsonResponse({ code: '0', data: [{ oi: '100', oiCcy: '10', ts: String(Date.now()) }] });
        }
        if (url.includes('/api/v5/public/mark-price')) {
          return jsonResponse({ code: '0', data: [{ markPx: String(lastClose) }] });
        }
        if (url.includes('/api/v5/market/books')) {
          return jsonResponse({
            code: '0',
            data: [
              {
                ts: String(Date.now() - 400),
                bids: [[String(lastClose - 0.02), '500', '0', '5']],
                asks: [[String(lastClose + 0.02), '500', '0', '5']],
              },
            ],
          });
        }
        if (url.includes('/api/v5/market/candles')) {
          const bar = new URL(url).searchParams.get('bar');
          const data =
            bar === '15m' ? toOkxKlines(c15m) : bar === '4H' ? toOkxKlines(c4h) : toOkxKlines(c1h);
          return jsonResponse({ code: '0', data });
        }
        throw new Error(`Unexpected OKX URL: ${url}`);
      });

      const report = await runFullInstrumentAnalysis({
        exchange: 'okx',
        exchangeSymbol: 'BTC-USDT-SWAP',
        timeframe: '1h',
      });

      assert.equal(report.liquidity.quantityNormalized, false);
      assert.equal(report.liquidity.checks.quantityNormalization, 'BLOCKED');
      assert.equal(report.liquidity.status, 'BLOCKED');
      assert.equal(report.liquidity.visibleDepthUsdt, null);
      assert.equal(report.funding.status, 'BLOCKED');
      assert.equal(report.verification.checks.find((c) => c.id === 'orderbook_quantity_normalization')?.status, 'BLOCKED');
      assert.equal(report.verification.checks.find((c) => c.id === 'funding_cost_threshold')?.status, 'BLOCKED');
      assert.equal(report.verification.overallStatus, 'BLOCKED');
      assert.equal(report.verification.signal_approved, false);
      assert.equal(report.verification.execution_enabled, false);
    }
  } finally {
    setFetchImplementation(null);
    clearContractsCacheForTests();
    resetProviderHealthForTests();
  }
});

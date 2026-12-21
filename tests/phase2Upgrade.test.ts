import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  BacktestConfig,
  OhlcvCandle,
  PublishedResearchSignal,
} from '../src/types/market.ts';
import { runHistoricalBacktest } from '../server/engines/backtest.ts';
import { evaluateConfluence } from '../server/engines/confluence.ts';
import { evaluatePortfolioCorrelation } from '../server/engines/correlationFilter.ts';
import { computeEmaDirectionalBias, runTechnicalAnalysis } from '../server/engines/indicators.ts';
import { evaluateMtfLiquidityAlignment } from '../server/engines/liquidity.ts';
import { computeBtcDependency } from '../server/engines/marketRegime.ts';
import { evaluateReversalIntelligence } from '../server/engines/reversalIntelligence.ts';
import {
  computeAutomatedSignalPerformance,
  MIN_PERFORMANCE_SAMPLE_SIZE,
} from '../server/engines/signalPerformanceEngine.ts';
import { analyzeMarketStructure } from '../server/engines/structure.ts';
import {
  DEFAULT_AUTO_SIGNAL_CONFIG,
  inspectAutoSignalConfigConsistency,
} from '../server/storage/signalConfigStore.ts';
import { publishPipelineRunSignals } from '../server/storage/signalPublicationStore.ts';
import { evaluateCandidatePipelineFromSnapshot } from '../server/engines/signalPipeline.ts';
import type { MarketStructureResult, TechnicalAnalysisResult } from '../src/types/market.ts';

const BASE_TIME = Date.UTC(2026, 0, 1, 0, 0, 0);
const TF_15M = 15 * 60 * 1000;

function makeCandles(
  closes: number[],
  options?: {
    startTime?: number;
    tfMs?: number;
    bullishClose?: boolean;
    volume?: number;
  }
): OhlcvCandle[] {
  const startTime = options?.startTime ?? BASE_TIME;
  const tfMs = options?.tfMs ?? TF_15M;
  return closes.map((close, idx) => {
    const prevClose = idx > 0 ? closes[idx - 1] : close;
    const open = options?.bullishClose === true
      ? close * 0.995
      : options?.bullishClose === false
        ? close * 1.005
        : prevClose;
    const high = Math.max(open, close) * 1.003;
    const low = Math.min(open, close) * 0.997;
    return {
      openTime: startTime + idx * tfMs,
      closeTime: startTime + (idx + 1) * tfMs - 1,
      open,
      high,
      low,
      close,
      volume: options?.volume ?? 1000,
      quoteVolume: (options?.volume ?? 1000) * close,
      isClosed: true,
    };
  });
}

function makeMockSignal(overrides: Partial<PublishedResearchSignal> & { signalId: string; canonicalAssetId: string }): PublishedResearchSignal {
  const nowIso = new Date(BASE_TIME + 120 * TF_15M).toISOString();
  return {
    signalVersion: 1,
    direction: 'LONG',
    timeframe: '15m',
    profiles: ['MID_CAP'],
    preferredExchange: 'binance',
    preferredSymbol: `${overrides.canonicalAssetId}USDT`,
    state: 'STOP_LOSS_OBSERVED',
    stateHistory: [{ fromState: null, toState: 'PUBLISHED', at: nowIso, reason: 'test' }],
    publishedAt: nowIso,
    updatedAt: nowIso,
    referenceEntry: 100,
    entryZoneLow: 99.5,
    entryZoneHigh: 100.5,
    stopLossReference: 95,
    stopDistancePct: 5,
    targets: [
      { level: 'T1', price: 105, rrMultiple: 1, basis: 'test' },
      { level: 'T2', price: 110, rrMultiple: 2, basis: 'test' },
      { level: 'T3', price: 115, rrMultiple: 3, basis: 'test' },
    ],
    primaryTargetPrice: 115,
    riskRewardRatio: 3,
    confluenceAligned: 4,
    confluenceTotal: 5,
    spreadBps: 2,
    estimatedSlippageBps: 1.5,
    adverseFundingCostBps: 1,
    retestObserved: false,
    verificationId: 'VER-TEST',
    pipelineRunId: 'PIPE-TEST',
    configVersion: 1,
    configHash: 'testhash',
    signal_approved: false,
    execution_enabled: false,
    ...overrides,
  } as PublishedResearchSignal;
}

test('confluence: directional volume aligns strictly with closed candle flow and conflicts opposite direction', () => {
  const series = Array.from({ length: 80 }, (_, i) => 100 + i * 0.2);
  const bullCandles = makeCandles(series, { bullishClose: true, volume: 1000 });
  bullCandles[bullCandles.length - 1] = {
    ...bullCandles[bullCandles.length - 1],
    open: 114.0,
    low: 113.8,
    high: 116.5,
    close: 116.4, // strong close near high (clv >= 0.55)
    volume: 2500, // high relative volume
  };
  const tech = runTechnicalAnalysis(bullCandles);
  const struct = analyzeMarketStructure(bullCandles);

  const longConf = evaluateConfluence(tech, struct, 'LONG', { longMaxExclusive: 45, shortMinExclusive: 55 }, bullCandles);
  const shortConf = evaluateConfluence(tech, struct, 'SHORT', { longMaxExclusive: 45, shortMinExclusive: 55 }, bullCandles);
  const longVol = longConf.factors.find((f) => f.id === 'relative_volume');
  const shortVol = shortConf.factors.find((f) => f.id === 'relative_volume');

  assert.equal(longVol?.bullishAligned, true);
  assert.equal(longVol?.bearishAligned, false);
  assert.equal(longVol?.conflict, false);
  assert.equal(shortVol?.bullishAligned, true);
  assert.equal(shortVol?.bearishAligned, false);
  assert.equal(shortVol?.conflict, true);

  // Bearish high-volume closed candle
  const bearCandles = makeCandles(series, { bullishClose: false, volume: 1000 });
  bearCandles[bearCandles.length - 1] = {
    ...bearCandles[bearCandles.length - 1],
    open: 116.5,
    high: 116.7,
    low: 113.8,
    close: 113.9,
    volume: 2500,
  };
  const bearTech = runTechnicalAnalysis(bearCandles);
  const bearStruct = analyzeMarketStructure(bearCandles);
  const bearShortConf = evaluateConfluence(bearTech, bearStruct, 'SHORT', { longMaxExclusive: 45, shortMinExclusive: 55 }, bearCandles);
  const bearLongConf = evaluateConfluence(bearTech, bearStruct, 'LONG', { longMaxExclusive: 45, shortMinExclusive: 55 }, bearCandles);

  assert.equal(bearShortConf.factors.find((f) => f.id === 'relative_volume')?.bearishAligned, true);
  assert.equal(bearShortConf.factors.find((f) => f.id === 'relative_volume')?.conflict, false);
  assert.equal(bearLongConf.factors.find((f) => f.id === 'relative_volume')?.conflict, true);
});

test('indicators: computeEmaDirectionalBias blocks missing slope and honors requireEma200', () => {
  const missingSlope = computeEmaDirectionalBias(105, 103, 100, 95, null);
  assert.equal(missingSlope.bias, 'BLOCKED');

  const missingEma200Strict = computeEmaDirectionalBias(105, 103, 100, null, 0.4, {
    requireEma200: true,
  });
  assert.equal(missingEma200Strict.bias, 'BLOCKED');

  const missingEma200Legacy = computeEmaDirectionalBias(105, 103, 100, null, 0.4);
  assert.equal(missingEma200Legacy.bias, 'BULLISH');
  assert.ok(missingEma200Legacy.rationale.includes('EMA 200 UNAVAILABLE'));
});

test('liquidity: MTF liquidity alignment marks fewer than 60 closed candles as BLOCKED', () => {
  const shortCandles = makeCandles(Array.from({ length: 40 }, (_, i) => 100 + i * 0.1));
  const res = evaluateMtfLiquidityAlignment({
    candidateDirection: 'LONG',
    candles15m: shortCandles,
    candles1h: shortCandles,
    candles4h: shortCandles,
    nowMs: shortCandles[shortCandles.length - 1].closeTime + 1000,
  });
  assert.equal(res.tf15m.dataStatus, 'BLOCKED');
});

test('correlationFilter: enforces fail-safe fallback cap on missing/stale data and ignores opposite-direction stacking', () => {
  const baseSeries = Array.from({ length: 70 }, (_, i) => 100 * Math.exp(0.002 * i + 0.01 * Math.sin(i * 0.7)));
  const candCandles = makeCandles(baseSeries);
  const nowMs = candCandles[candCandles.length - 1].closeTime + 5000;

  // Empty active signals -> PASS / VERIFIED
  const emptyRes = evaluatePortfolioCorrelation({
    candidateAsset: 'SOL',
    candidateDirection: 'LONG',
    candidateCandles: candCandles,
    activeSignals: [],
    activeAssetCandles: new Map(),
    nowMs,
  });
  assert.equal(emptyRes.allowed, true);
  assert.equal(emptyRes.status, 'PASS');
  assert.equal(emptyRes.correlationStatus, 'VERIFIED');

  // 2 same-direction active signals with MISSING candles -> BLOCKED by fallback cap (2)
  const twoSameDir = [
    makeMockSignal({ signalId: 'S1', canonicalAssetId: 'ETH', direction: 'LONG', state: 'ACTIVE_MONITORING' }),
    makeMockSignal({ signalId: 'S2', canonicalAssetId: 'BNB', direction: 'LONG', state: 'ACTIVE_MONITORING' }),
  ];
  const missingFallback = evaluatePortfolioCorrelation({
    candidateAsset: 'SOL',
    candidateDirection: 'LONG',
    candidateCandles: candCandles,
    activeSignals: twoSameDir,
    activeAssetCandles: new Map(),
    maxStaleMs: TF_15M * 3,
    nowMs,
  });
  assert.equal(missingFallback.allowed, false);
  assert.equal(missingFallback.status, 'BLOCKED');
  assert.equal(missingFallback.fallbackTriggered, true);
  assert.equal(missingFallback.correlationStatus, 'UNAVAILABLE');

  // Perfectly correlated OPPOSITE-direction position -> NOT blocked by same-direction stacking
  const oppActive = [
    makeMockSignal({ signalId: 'S3', canonicalAssetId: 'ETH', direction: 'SHORT', state: 'ACTIVE_MONITORING' }),
  ];
  const oppRes = evaluatePortfolioCorrelation({
    candidateAsset: 'SOL',
    candidateDirection: 'LONG',
    candidateCandles: candCandles,
    activeSignals: oppActive,
    activeAssetCandles: new Map([['ETH', candCandles]]),
    maxStaleMs: TF_15M * 3,
    nowMs,
  });
  assert.equal(oppRes.allowed, true);
  assert.equal(oppRes.oppositeDirectionCount, 1);
  assert.equal(oppRes.sameDirectionCount, 0);

  // Perfectly correlated SAME-direction position -> FAIL
  const sameActive = [
    makeMockSignal({ signalId: 'S4', canonicalAssetId: 'ETH', direction: 'LONG', state: 'ACTIVE_MONITORING' }),
  ];
  const sameRes = evaluatePortfolioCorrelation({
    candidateAsset: 'SOL',
    candidateDirection: 'LONG',
    candidateCandles: candCandles,
    activeSignals: sameActive,
    activeAssetCandles: new Map([['ETH', candCandles]]),
    maxStaleMs: TF_15M * 3,
    nowMs,
  });
  assert.equal(sameRes.allowed, false);
  assert.equal(sameRes.status, 'FAIL');
});

test('signalPerformanceEngine: includes MID_CAP/MICRO_CAP tiers and sampleSufficiency tagging', () => {
  const smallCohort = [
    makeMockSignal({ signalId: 'P1', canonicalAssetId: 'A', profiles: ['MID_CAP'], resolvedOutcome: 'TARGET_3', state: 'TARGET_3_OBSERVED' }),
    makeMockSignal({ signalId: 'P2', canonicalAssetId: 'B', profiles: ['MICRO_CAP'], resolvedOutcome: 'STOP_LOSS', state: 'STOP_LOSS_OBSERVED' }),
  ];
  const smallReport = computeAutomatedSignalPerformance(smallCohort);
  const midRow = smallReport.byCoinCapTier?.find((r) => r.key === 'MID_CAP');
  const microRow = smallReport.byCoinCapTier?.find((r) => r.key === 'MICRO_CAP');
  assert.ok(midRow);
  assert.ok(microRow);
  assert.equal(midRow.sampleSufficiency, 'INSUFFICIENT_SAMPLE');
  assert.equal(midRow.minRecommendedSample, MIN_PERFORMANCE_SAMPLE_SIZE);
  assert.equal(smallReport.strongestConditions?.[0]?.sampleSufficiency, 'INSUFFICIENT_SAMPLE');

  const largeCohort = Array.from({ length: 10 }, (_, idx) =>
    makeMockSignal({
      signalId: `L${idx}`,
      canonicalAssetId: `C${idx}`,
      profiles: ['MID_CAP'],
      resolvedOutcome: idx % 2 === 0 ? 'TARGET_3' : 'STOP_LOSS',
      state: idx % 2 === 0 ? 'TARGET_3_OBSERVED' : 'STOP_LOSS_OBSERVED',
    })
  );
  const largeReport = computeAutomatedSignalPerformance(largeCohort);
  const largeMidRow = largeReport.byCoinCapTier?.find((r) => r.key === 'MID_CAP');
  assert.equal(largeMidRow?.sampleSufficiency, 'SUFFICIENT');
});

test('configConsistency: detects quota sum > maxAssetsPerScan without mutating config', () => {
  const drifted = structuredClone(DEFAULT_AUTO_SIGNAL_CONFIG);
  drifted.scanning.profile = 'BOTH';
  drifted.scanning.maxAssetsPerScan = 12;
  drifted.scanning.profileQuotas = { major: 5, midCap: 7, microCap: 6 };

  const report = inspectAutoSignalConfigConsistency(drifted);
  assert.equal(report.consistent, false);
  assert.equal(report.quotaSum, 18);
  assert.equal(report.maxAssetsPerScan, 12);
  assert.equal(report.differsFromDefaultProfile, true);
  assert.equal(drifted.scanning.profile, 'BOTH');
  assert.equal(drifted.scanning.maxAssetsPerScan, 12);
});

test('marketRegime: computeBtcDependency measures real correlation/beta and returns UNAVAILABLE when insufficient', () => {
  const btcSeries = Array.from({ length: 80 }, (_, i) => 50000 * Math.exp(0.001 * i + 0.015 * Math.sin(i * 0.6)));
  const btcCandles = makeCandles(btcSeries);
  // Asset with ~1.5x BTC return beta
  const altSeries: number[] = [100];
  for (let i = 1; i < btcSeries.length; i += 1) {
    const btcRet = Math.log(btcSeries[i] / btcSeries[i - 1]);
    altSeries.push(altSeries[i - 1] * Math.exp(1.5 * btcRet));
  }
  const altCandles = makeCandles(altSeries);

  const dep = computeBtcDependency({
    assetId: 'SOL',
    assetCandles: altCandles,
    btcCandles,
    candidateDirection: 'LONG',
    timeframe: '15m',
    nowMs: altCandles[altCandles.length - 1].closeTime + 1000,
  });
  assert.equal(dep.status, 'HIGH_BTC_DEPENDENT');
  assert.ok(dep.btcCorrelation !== null && dep.btcCorrelation > 0.99);
  assert.ok(dep.btcBeta !== null && Math.abs(dep.btcBeta - 1.5) < 0.05);

  const unavail = computeBtcDependency({
    assetId: 'SOL',
    assetCandles: altCandles.slice(0, 10),
    btcCandles,
  });
  assert.equal(unavail.status, 'UNAVAILABLE');
  assert.equal(unavail.btcCorrelation, null);
  assert.equal(unavail.btcBeta, null);
});

test('reversalIntelligence: strictly closed-candle 3-stage output keeps safety locks false', () => {
  const shortCandles = makeCandles(Array.from({ length: 20 }, (_, i) => 100 - i * 0.2));
  const insufficient = evaluateReversalIntelligence({
    closedCandles: shortCandles,
    technical: null,
    structure: null,
    timeframe: '15m',
  });
  assert.equal(insufficient.stage, 'UNCONFIRMED');
  assert.equal(insufficient.signal_approved, false);
  assert.equal(insufficient.execution_enabled, false);

  const series = Array.from({ length: 90 }, (_, i) => 120 - i * 0.3 + Math.sin(i * 0.4) * 1.2);
  const candles = makeCandles(series);
  const tech = runTechnicalAnalysis(candles);
  const struct = analyzeMarketStructure(candles);
  const res = evaluateReversalIntelligence({
    closedCandles: candles,
    technical: tech,
    structure: struct,
    timeframe: '15m',
    candidateDirection: 'LONG',
    nowMs: candles[candles.length - 1].closeTime + 1000,
  });
  assert.equal(res.direction, 'LONG');
  assert.equal(res.signal_approved, false);
  assert.equal(res.execution_enabled, false);
  assert.ok(res.checks.length > 0);
  assert.ok(res.expiryBars >= 2);
});

test('backtest: UNIFIED_LIVE_STRATEGY mode reports explicit PARTIAL_HISTORICAL_OHLCV_ONLY and zero lookahead', () => {
  const series = Array.from({ length: 150 }, (_, i) => 100 + i * 0.15 + Math.sin(i * 0.35) * 1.8);
  const candles = makeCandles(series);
  const baseConfig: BacktestConfig = {
    exchange: 'binance',
    exchangeSymbol: 'BTCUSDT',
    timeframe: '15m',
    evaluationMode: 'UNIFIED_LIVE_STRATEGY',
    initialCapitalUsdt: 10000,
    riskPerTradePct: 1,
    riskRewardRatio: 2,
    feeBpsPerSide: 5,
    spreadBps: 2,
    slippageBps: 1,
    fundingBpsPer8h: 1,
    mode: 'IN_SAMPLE',
    inSampleRatio: 0.7,
  };

  const unifiedRes = runHistoricalBacktest(candles, baseConfig, candles[candles.length - 1].closeTime + 1000);
  assert.equal(unifiedRes.status, 'COMPLETED');
  assert.equal(unifiedRes.evaluationMode, 'UNIFIED_LIVE_STRATEGY');
  assert.equal(unifiedRes.dataCompleteness, 'PARTIAL_HISTORICAL_OHLCV_ONLY');
  assert.equal(unifiedRes.lookAheadChecksPassed, true);
  // Without HTF candles supplied, live strategy engine blocks MTF rather than fabricating signals
  assert.equal(unifiedRes.overall.tradeCount, 0);

  const legacyRes = runHistoricalBacktest(candles, {
    ...baseConfig,
    evaluationMode: undefined,
  }, candles[candles.length - 1].closeTime + 1000);
  assert.equal(legacyRes.evaluationMode, 'LEGACY_RESEARCH_SETUP');
});

test('signalPipeline: attaches reversalIntelligence and btcDependency while keeping safety locks false', () => {
  const series = Array.from({ length: 120 }, (_, i) => 100 + i * 0.2 + Math.sin(i * 0.5) * 0.8);
  const candles = makeCandles(series);
  const nowMs = candles[candles.length - 1].closeTime + 5000;
  const out = evaluateCandidatePipelineFromSnapshot({
    candidate: {
      canonicalAssetId: 'ETH',
      assetName: 'Ethereum',
      profiles: ['MAJOR_COINS'],
      verifiedExchanges: ['binance'],
      exchangeSymbols: { binance: 'ETHUSDT' },
      marketCapUsd: 300_000_000_000,
      volume24hUsd: 10_000_000_000,
      priceUsd: candles[candles.length - 1].close,
      listingCount: 1,
    } as unknown as Parameters<typeof evaluateCandidatePipelineFromSnapshot>[0]['candidate'],
    timeframe: '15m',
    analysisExchange: 'binance',
    analysisSymbol: 'ETHUSDT',
    lowerCandles: candles,
    primaryCandles: candles,
    higherCandles: candles,
    candles15m: candles,
    candles1h: candles,
    candles4h: candles,
    venueSnapshots: [],
    btcCandles: candles,
    config: DEFAULT_AUTO_SIGNAL_CONFIG,
    nowMs,
  });

  assert.equal(out.signal_approved, false);
  assert.equal(out.execution_enabled, false);
  assert.ok(out.btcDependency);
  assert.ok(out.reversalIntelligence);
  assert.equal(out.reversalIntelligence.signal_approved, false);
  assert.equal(out.reversalIntelligence.execution_enabled, false);
});

test('signalPublicationStore: fails closed when instrumentIdentityVerified is undefined', () => {
  const fakeCandidate = {
    canonicalAssetId: 'UNVER',
    assetName: 'Unverified Coin',
    profiles: ['MAJOR_COINS' as const],
    timeframe: '15m' as const,
    analysisExchange: 'binance' as const,
    analysisSymbol: 'UNVERUSDT',
    preferredExchange: 'binance' as const,
    preferredSymbol: 'UNVERUSDT',
    candidateDirection: 'LONG' as const,
    overallOutcome: 'QUALIFIED_RESEARCH_CANDIDATE' as const,
    stages: [],
    dataQualityStatus: 'PASS' as const,
    strategyStatus: 'PASS' as const,
    longConditionsPassed: 10,
    shortConditionsPassed: 0,
    retestObserved: true,
    mtfStatus: 'BULLISH_ALIGNED' as const,
    mtfCheckStatus: 'PASS' as const,
    venueSelectionStatus: 'PASS' as const,
    eligibleVenueCount: 1,
    liquidityStatus: 'PASS' as const,
    fundingStatus: 'PASS' as const,
    setupStatus: 'PASS' as const,
    confluenceStatus: 'PASS' as const,
    confluenceAligned: 4,
    verifierStatus: 'PASS' as const,
    verificationId: 'VER-UNVER',
    referenceEntry: 100,
    stopLossReference: 95,
    targetReference: 115,
    riskRewardRatio: 3,
    spreadBps: 2,
    estimatedSlippageBps: 1,
    adverseFundingCostBps: 1,
    blockingReasons: [],
    rejectionReasons: [],
    evaluatedAt: new Date(BASE_TIME).toISOString(),
    signal_approved: false as const,
    execution_enabled: false as const,
    verification: {
      overallStatus: 'PASS',
      instrumentIdentityVerified: undefined,
    },
    technical: null as unknown as TechnicalAnalysisResult,
    structure: null as unknown as MarketStructureResult,
  };

  const pub = publishPipelineRunSignals(
    {
      pipelineRunId: 'PIPE-UNVER-TEST',
      discoveryId: 'DISC-UNVER',
      profile: 'ALL',
      timeframe: '15m',
      configVersion: 1,
      configHash: 'testhash',
      startedAt: new Date(BASE_TIME).toISOString(),
      completedAt: new Date(BASE_TIME).toISOString(),
      durationMs: 1,
      profileAEligible: 1,
      profileBEligible: 0,
      evaluatedCount: 1,
      qualifiedCount: 1,
      rejectedCount: 0,
      blockedCount: 0,
      noValidSignalNotice: null,
      candidates: [fakeCandidate as unknown as Parameters<typeof publishPipelineRunSignals>[0]['candidates'][number]],
      providerErrors: [],
      signal_approved: false,
      execution_enabled: false,
    },
    { config: DEFAULT_AUTO_SIGNAL_CONFIG, nowMs: BASE_TIME, persist: false } as unknown as Parameters<typeof publishPipelineRunSignals>[1]
  );

  // Must NOT publish when instrumentIdentityVerified is undefined (fail-closed)
  assert.equal(pub.publishedSignals.length, 0);
  assert.equal(pub.rejectedNotQualifiedCount, 1);
});

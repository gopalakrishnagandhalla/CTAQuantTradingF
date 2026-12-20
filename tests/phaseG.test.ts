import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { evaluateCandidatePipelineFromSnapshot } from '../server/engines/signalPipeline.ts';
import { analyzeMarketStructure } from '../server/engines/structure.ts';
import type { VenueSnapshotInput } from '../server/engines/venueSelector.ts';
import { DEFAULT_AUTO_SIGNAL_CONFIG } from '../server/storage/signalConfigStore.ts';
import {
  clearSignalPublicationStoreForTests,
  expireStaleSignals,
  getActiveSignalCooldowns,
  getPublishedSignalById,
  getSignalPublicationAudit,
  listPublishedSignals,
  publishPipelineRunSignals,
  setSignalPublicationDataDirForTests,
  transitionPublishedSignalState,
} from '../server/storage/signalPublicationStore.ts';
import {
  SUPPORTED_EXCHANGES,
  TIMEFRAME_MS,
  type AutomatedCandidateDescriptor,
  type AutomatedPipelineCandidateResult,
  type AutomatedPipelineRunResult,
  type ExchangeId,
  type FundingSnapshot,
  type NormalizedContract,
  type OhlcvCandle,
  type OrderBookSnapshot,
  type PrimaryTimeframe,
  type Timeframe,
} from '../src/types/market.ts';

// SYNTHETIC TEST FIXTURES — strictly for deterministic Phase G unit & persistence testing.

function buildSyntheticTrendCandles(params: {
  count: number;
  timeframe: Timeframe;
  direction: 'UP' | 'DOWN';
  nowMs: number;
}): OhlcvCandle[] {
  const { count, timeframe, direction, nowMs } = params;
  const tfMs = TIMEFRAME_MS[timeframe];
  const lastClosedOpen = nowMs - 15_000 - tfMs;
  const start = lastClosedOpen - (count - 1) * tfMs;
  const candles: OhlcvCandle[] = [];
  const sign = direction === 'UP' ? 1 : -1;
  let price = direction === 'UP' ? 200 : 300;

  const mainCount = count - 3;
  for (let i = 0; i < mainCount; i += 1) {
    const openTime = start + i * tfMs;
    const closeTime = openTime + tfMs;
    const phase = i % 10;
    const step = phase < 6 ? 1.15 * sign : -0.95 * sign;
    const open = price;
    const close = Math.max(10, price + step);
    const high = Math.max(open, close) + 0.45;
    const low = Math.max(5, Math.min(open, close) - 0.45);
    candles.push({
      openTime,
      closeTime,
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

  const interimStruct = analyzeMarketStructure(candles);
  const refLevel =
    direction === 'UP'
      ? (interimStruct.recentSwingHigh?.price ?? price + 1.5)
      : (interimStruct.recentSwingLow?.price ?? price - 1.5);

  const b1Open = price;
  const b1Close = direction === 'UP' ? Math.max(price + 1.2, refLevel + 1.1) : Math.min(price - 1.2, refLevel - 1.1);
  candles.push({
    openTime: start + mainCount * tfMs,
    closeTime: start + (mainCount + 1) * tfMs,
    open: b1Open,
    high: Math.max(b1Open, b1Close) + 0.35,
    low: Math.min(b1Open, b1Close) - 0.35,
    close: b1Close,
    volume: 1350,
    quoteVolume: 1350 * b1Close,
    isClosed: true,
  });

  const b2Open = b1Close;
  const b2Close = direction === 'UP' ? refLevel + 0.9 : refLevel - 0.9;
  const b2Low = direction === 'UP' ? refLevel - 0.15 : Math.min(b2Open, b2Close) - 0.35;
  const b2High = direction === 'UP' ? Math.max(b2Open, b2Close) + 0.35 : refLevel + 0.15;
  candles.push({
    openTime: start + (mainCount + 1) * tfMs,
    closeTime: start + (mainCount + 2) * tfMs,
    open: b2Open,
    high: b2High,
    low: b2Low,
    close: b2Close,
    volume: 1450,
    quoteVolume: 1450 * b2Close,
    isClosed: true,
  });

  const b3Open = b2Close;
  const b3Close = direction === 'UP' ? b2Close + 1.05 : b2Close - 1.05;
  candles.push({
    openTime: start + (mainCount + 2) * tfMs,
    closeTime: start + (mainCount + 3) * tfMs,
    open: b3Open,
    high: Math.max(b3Open, b3Close) + 0.35,
    low: Math.min(b3Open, b3Close) - 0.35,
    close: b3Close,
    volume: 1600,
    quoteVolume: 1600 * b3Close,
    isClosed: true,
  });

  return candles;
}

function makeVenueSnapshot(exchange: ExchangeId, base: string, mid: number, nowMs: number): VenueSnapshotInput {
  const symbol = exchange === 'okx' ? `${base}-USDT-SWAP` : `${base}USDT`;
  const contract: NormalizedContract = {
    exchange,
    exchangeSymbol: symbol,
    canonicalAssetId: base,
    baseCurrency: base,
    quoteCurrency: 'USDT',
    settlementCurrency: 'USDT',
    contractType: 'PERPETUAL',
    active: true,
    contractMultiplier: 1,
    contractValueCurrency: base,
    quantityUnit: 'BASE',
    quantityNormalized: true,
    tickSize: 0.01,
    quantityStep: 0.01,
    minOrderQty: 0.01,
    maxOrderQty: 100000,
    minNotional: 5,
    verified: true,
    verificationIssues: [],
    source: 'SYNTHETIC_TEST_FIXTURE',
    fetchedAt: new Date(nowMs).toISOString(),
  };

  const bid = Number((mid * 0.99995).toFixed(4));
  const ask = Number((mid * 1.00005).toFixed(4));
  const qty = 2000;
  const orderBook: OrderBookSnapshot = {
    exchange,
    exchangeSymbol: symbol,
    bids: [
      { price: bid, rawQuantity: qty, baseQuantity: qty, quoteNotional: Number((bid * qty).toFixed(2)) },
      { price: Number((bid * 0.9995).toFixed(4)), rawQuantity: qty, baseQuantity: qty, quoteNotional: Number((bid * 0.9995 * qty).toFixed(2)) },
    ],
    asks: [
      { price: ask, rawQuantity: qty, baseQuantity: qty, quoteNotional: Number((ask * qty).toFixed(2)) },
      { price: Number((ask * 1.0005).toFixed(4)), rawQuantity: qty, baseQuantity: qty, quoteNotional: Number((ask * 1.0005 * qty).toFixed(2)) },
    ],
    exchangeTimestamp: nowMs - 400,
    fetchedAt: new Date(nowMs).toISOString(),
    ageMs: 400,
    quantityUnit: 'BASE',
    contractMultiplier: 1,
    quantityNormalized: true,
    source: 'SYNTHETIC_TEST_FIXTURE',
  };

  const funding: FundingSnapshot = {
    exchange,
    exchangeSymbol: symbol,
    fundingRate: 0.00005,
    nextFundingTime: nowMs + 4 * 3600_000,
    fundingIntervalHours: 8,
    exchangeTimestamp: nowMs - 400,
    fetchedAt: new Date(nowMs).toISOString(),
    source: 'SYNTHETIC_TEST_FIXTURE',
  };

  return { exchange, contract, orderBook, funding };
}

function makeQualifiedCandidate(
  base: string,
  direction: 'LONG' | 'SHORT',
  timeframe: PrimaryTimeframe,
  nowMs: number
): AutomatedPipelineCandidateResult {
  const dir = direction === 'LONG' ? 'UP' : 'DOWN';
  const lower = buildSyntheticTrendCandles({ count: 90, timeframe: '5m', direction: dir, nowMs });
  const primary = buildSyntheticTrendCandles({ count: 110, timeframe, direction: dir, nowMs });
  const higher = buildSyntheticTrendCandles({ count: 90, timeframe: '1h', direction: dir, nowMs });
  const candles4h = buildSyntheticTrendCandles({ count: 110, timeframe: '4h', direction: dir, nowMs });
  const mid = primary[primary.length - 1].close;

  const descriptor: AutomatedCandidateDescriptor = {
    canonicalAssetId: base,
    assetName: base,
    profiles: ['MAJOR_COINS'],
    eligible: true,
    marketCapUsd: 200_000_000_000,
    volume24hUsd: 8_000_000_000,
    currentPrice: mid,
    priceChange24hPct: 1.5,
    mappingOutcome: 'MATCHED',
    verifiedExchangeCount: 4,
    requiredExchangeCount: 4,
    verifiedExchanges: [...SUPPORTED_EXCHANGES],
    exchangeSymbols: {
      binance: `${base}USDT`,
      bybit: `${base}USDT`,
      bitget: `${base}USDT`,
      okx: `${base}-USDT-SWAP`,
    },
    category: 'Layer 1',
    rejectionReasons: [],
    evaluatedAt: new Date(nowMs).toISOString(),
  };

  // Explicit non-overlapping test-only RSI override so synthetic trend fixture focuses on atomic publication, dedupe & cooldowns
  const testCfg = structuredClone(DEFAULT_AUTO_SIGNAL_CONFIG);
  if (direction === 'SHORT') {
    testCfg.strategy.rsiLongMaxExclusive = 20;
    testCfg.strategy.rsiShortMinExclusive = 25;
  } else {
    testCfg.strategy.rsiLongMaxExclusive = 75;
    testCfg.strategy.rsiShortMinExclusive = 80;
  }

  return evaluateCandidatePipelineFromSnapshot({
    candidate: descriptor,
    timeframe,
    analysisExchange: 'okx',
    analysisSymbol: `${base}-USDT-SWAP`,
    lowerCandles: lower,
    primaryCandles: primary,
    higherCandles: higher,
    candles4h,
    venueSnapshots: [makeVenueSnapshot('okx', base, mid, nowMs)],
    config: testCfg,
    nowMs,
  });
}

function makePipelineRun(
  runId: string,
  candidates: AutomatedPipelineCandidateResult[],
  timeframe: PrimaryTimeframe,
  nowMs: number
): AutomatedPipelineRunResult {
  const qualifiedCount = candidates.filter((c) => c.overallOutcome === 'QUALIFIED_RESEARCH_CANDIDATE').length;
  const rejectedCount = candidates.filter((c) => c.overallOutcome === 'REJECTED').length;
  const blockedCount = candidates.filter((c) => c.overallOutcome === 'BLOCKED').length;
  const iso = new Date(nowMs).toISOString();
  return {
    pipelineRunId: runId,
    discoveryId: 'DISC-TEST',
    profile: 'MAJOR_COINS',
    timeframe,
    configVersion: 1,
    configHash: 'testhash1234',
    startedAt: iso,
    completedAt: iso,
    durationMs: 120,
    profileAEligible: 5,
    profileBEligible: 0,
    evaluatedCount: candidates.length,
    qualifiedCount,
    rejectedCount,
    blockedCount,
    noValidSignalNotice: qualifiedCount === 0 ? 'NO VALID RESEARCH SIGNAL — synthetic test zero qualified.' : null,
    candidates,
    providerErrors: [],
    signal_approved: false,
    execution_enabled: false,
  };
}

function withTempSignalStore(fn: () => void): void {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctaquant-phaseG-'));
  setSignalPublicationDataDirForTests(tmpDir);
  try {
    clearSignalPublicationStoreForTests();
    fn();
  } finally {
    setSignalPublicationDataDirForTests(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('Phase G Signal Publication Store: publishes qualified signal atomically with unique ID, state history, and safety locks', () => {
  withTempSignalStore(() => {
    const nowMs = Date.UTC(2026, 5, 10, 12, 0, 0);
    const solLong = makeQualifiedCandidate('SOL', 'LONG', '15m', nowMs);
    assert.equal(solLong.overallOutcome, 'QUALIFIED_RESEARCH_CANDIDATE');

    const batch = publishPipelineRunSignals(makePipelineRun('PIPE-G1', [solLong], '15m', nowMs), {
      config: DEFAULT_AUTO_SIGNAL_CONFIG,
      nowMs,
    });

    assert.equal(batch.publishedCount, 1);
    assert.equal(batch.suppressedDuplicateCount, 0);
    assert.equal(batch.suppressedCooldownCount, 0);
    assert.equal(batch.suppressedConflictCount, 0);
    assert.equal(batch.signal_approved, false);
    assert.equal(batch.execution_enabled, false);

    const sig = batch.publishedSignals[0];
    assert.match(sig.signalId, /^SIG-[A-Z0-9-]+$/);
    assert.equal(sig.canonicalAssetId, 'SOL');
    assert.equal(sig.direction, 'LONG');
    assert.equal(sig.state, 'PUBLISHED');
    assert.equal(sig.targets.length, 3);
    assert.equal(sig.stateHistory.length, 1);
    assert.equal(sig.stateHistory[0].toState, 'PUBLISHED');
    assert.equal(sig.signal_approved, false);
    assert.equal(sig.execution_enabled, false);

    // Reload from disk and verify persistence & lookup by ID
    const reloaded = getPublishedSignalById(sig.signalId, nowMs);
    assert.ok(reloaded);
    assert.equal(reloaded.signalId, sig.signalId);
    assert.equal(reloaded.verificationId, solLong.verificationId);

    const listed = listPublishedSignals({ activeOnly: true, nowMs });
    assert.equal(listed.signals.length, 1);
    assert.equal(listed.summary.activeSignalsCount, 1);
    assert.equal(listed.activeCooldowns.length, 1);
  });
});

test('Phase G Signal Publication Store: suppresses duplicate active signal and opposite-direction conflict', () => {
  withTempSignalStore(() => {
    const t0 = Date.UTC(2026, 5, 10, 12, 0, 0);
    const btcLong = makeQualifiedCandidate('BTC', 'LONG', '15m', t0);
    assert.equal(btcLong.overallOutcome, 'QUALIFIED_RESEARCH_CANDIDATE');

    const first = publishPipelineRunSignals(makePipelineRun('PIPE-G2-A', [btcLong], '15m', t0), {
      config: DEFAULT_AUTO_SIGNAL_CONFIG,
      nowMs: t0,
    });
    assert.equal(first.publishedCount, 1);
    const activeId = first.publishedSignals[0].signalId;

    // 1. Immediate duplicate BTC LONG 15m -> SUPPRESSED_DUPLICATE_ACTIVE
    const t1 = t0 + 5 * 60_000;
    const dupBatch = publishPipelineRunSignals(makePipelineRun('PIPE-G2-B', [btcLong], '15m', t1), {
      config: DEFAULT_AUTO_SIGNAL_CONFIG,
      nowMs: t1,
    });
    assert.equal(dupBatch.publishedCount, 0);
    assert.equal(dupBatch.suppressedDuplicateCount, 1);
    assert.equal(dupBatch.auditRecords[0].outcome, 'SUPPRESSED_DUPLICATE_ACTIVE');
    assert.equal(dupBatch.auditRecords[0].conflictingSignalId, activeId);

    // 2. Opposite-direction BTC SHORT 15m while BTC LONG is active -> SUPPRESSED_OPPOSITE_CONFLICT
    const btcShort = makeQualifiedCandidate('BTC', 'SHORT', '15m', t1);
    assert.equal(btcShort.overallOutcome, 'QUALIFIED_RESEARCH_CANDIDATE');
    const conflictBatch = publishPipelineRunSignals(makePipelineRun('PIPE-G2-C', [btcShort], '15m', t1), {
      config: DEFAULT_AUTO_SIGNAL_CONFIG,
      nowMs: t1,
    });
    assert.equal(conflictBatch.publishedCount, 0);
    assert.equal(conflictBatch.suppressedConflictCount, 1);
    assert.equal(conflictBatch.auditRecords[0].outcome, 'SUPPRESSED_OPPOSITE_CONFLICT');
    assert.equal(conflictBatch.auditRecords[0].conflictingSignalId, activeId);
  });
});

test('Phase G Signal Publication Store: enforces 60-minute cooldown after closure and allows re-publication once cooldown clears', () => {
  withTempSignalStore(() => {
    const t0 = Date.UTC(2026, 5, 10, 12, 0, 0);
    const ethLong = makeQualifiedCandidate('ETH', 'LONG', '15m', t0);
    assert.equal(ethLong.overallOutcome, 'QUALIFIED_RESEARCH_CANDIDATE');

    const first = publishPipelineRunSignals(makePipelineRun('PIPE-G3-A', [ethLong], '15m', t0), {
      config: DEFAULT_AUTO_SIGNAL_CONFIG, // 60m cooldown
      nowMs: t0,
    });
    assert.equal(first.publishedCount, 1);
    const firstId = first.publishedSignals[0].signalId;

    // Close the active signal 10 minutes later (simulating SL/TP/Invalidation)
    const tClosed = t0 + 10 * 60_000;
    const transitioned = transitionPublishedSignalState({
      signalId: firstId,
      toState: 'CLOSED',
      reason: 'Synthetic test closure',
      nowMs: tClosed,
    });
    assert.equal(transitioned?.state, 'CLOSED');
    assert.equal(transitioned?.stateHistory.length, 2);

    // 20 minutes after publication -> still inside 60-min cooldown -> SUPPRESSED_COOLDOWN
    const tMid = t0 + 20 * 60_000;
    const cooled = publishPipelineRunSignals(makePipelineRun('PIPE-G3-B', [ethLong], '15m', tMid), {
      config: DEFAULT_AUTO_SIGNAL_CONFIG,
      nowMs: tMid,
    });
    assert.equal(cooled.publishedCount, 0);
    assert.equal(cooled.suppressedCooldownCount, 1);
    assert.equal(cooled.auditRecords[0].outcome, 'SUPPRESSED_COOLDOWN');
    assert.equal(getActiveSignalCooldowns(tMid).length, 1);

    // 65 minutes after publication -> cooldown elapsed -> new signal published with distinct ID
    const tAfter = t0 + 65 * 60_000;
    const ethLongFresh = makeQualifiedCandidate('ETH', 'LONG', '15m', tAfter);
    const republished = publishPipelineRunSignals(makePipelineRun('PIPE-G3-C', [ethLongFresh], '15m', tAfter), {
      config: DEFAULT_AUTO_SIGNAL_CONFIG,
      nowMs: tAfter,
    });
    assert.equal(republished.publishedCount, 1);
    assert.notEqual(republished.publishedSignals[0].signalId, firstId);
  });
});

test('Phase G Signal Publication Store: auto-expires stale signals, rejects unverified candidates, and audits NO_VALID_SIGNAL', () => {
  withTempSignalStore(() => {
    const t0 = Date.UTC(2026, 5, 10, 12, 0, 0);

    // 1. Zero qualified candidates -> explicit NO_VALID_SIGNAL audit record
    const emptyBatch = publishPipelineRunSignals(makePipelineRun('PIPE-G4-EMPTY', [], '15m', t0), {
      config: DEFAULT_AUTO_SIGNAL_CONFIG,
      nowMs: t0,
    });
    assert.equal(emptyBatch.publishedCount, 0);
    assert.ok(emptyBatch.noValidSignalRecord);
    assert.equal(emptyBatch.noValidSignalRecord.outcome, 'NO_VALID_SIGNAL');

    const audit = getSignalPublicationAudit({ outcome: 'NO_VALID_SIGNAL', nowMs: t0 });
    assert.equal(audit.records.length, 1);
    assert.equal(audit.summary.noValidSignalAuditsCount, 1);

    // 2. Tampered candidate claiming QUALIFIED while verifierStatus='FAIL' -> REJECTED_NOT_QUALIFIED
    const xrpLong = makeQualifiedCandidate('XRP', 'LONG', '15m', t0);
    const tampered: AutomatedPipelineCandidateResult = {
      ...xrpLong,
      verifierStatus: 'FAIL',
      verification: { ...xrpLong.verification, overallStatus: 'FAIL' },
    };
    const tamperedBatch = publishPipelineRunSignals(makePipelineRun('PIPE-G4-TAMPER', [tampered], '15m', t0), {
      config: DEFAULT_AUTO_SIGNAL_CONFIG,
      nowMs: t0,
    });
    assert.equal(tamperedBatch.publishedCount, 0);
    assert.equal(tamperedBatch.rejectedNotQualifiedCount, 1);
    assert.equal(tamperedBatch.auditRecords[0].outcome, 'REJECTED_NOT_QUALIFIED');

    // 3. Valid publication followed by expiry sweep past signalExpiryMinutes (240m)
    const validBatch = publishPipelineRunSignals(makePipelineRun('PIPE-G4-VALID', [xrpLong], '15m', t0), {
      config: DEFAULT_AUTO_SIGNAL_CONFIG,
      nowMs: t0,
    });
    assert.equal(validBatch.publishedCount, 1);
    const sigId = validBatch.publishedSignals[0].signalId;

    const afterExpiryMs = t0 + 250 * 60_000;
    const sweep = expireStaleSignals(afterExpiryMs);
    assert.equal(sweep.expiredCount, 1);
    assert.equal(sweep.summary.activeSignalsCount, 0);
    assert.equal(sweep.summary.expiredSignalsCount, 1);

    const expiredSig = getPublishedSignalById(sigId, afterExpiryMs);
    assert.equal(expiredSig?.state, 'EXPIRED');
    assert.equal(expiredSig?.stateHistory.length, 2);
    assert.equal(expiredSig?.stateHistory[1].fromState, 'PUBLISHED');
    assert.equal(expiredSig?.stateHistory[1].toState, 'EXPIRED');
  });
});

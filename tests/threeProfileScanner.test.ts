import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildAutomatedCandidateUniverse } from '../server/engines/candidateDiscovery.ts';
import { selectFairThreeProfileQueue } from '../server/engines/signalPipeline.ts';
import {
  DEFAULT_AUTO_SIGNAL_CONFIG,
  setSignalConfigDataDirForTests,
  validateAutoSignalConfig,
} from '../server/storage/signalConfigStore.ts';
import { BackgroundScanWorker, setWorkerDataDirForTests } from '../server/worker/scanWorker.ts';
import type {
  AutomatedCandidateDescriptor,
  CandidateProfileTag,
  DiscoveredAsset,
  ExchangeId,
  NormalizedContract,
} from '../src/types/market.ts';

const NOW = 1_760_000_000_000;
const ISO = new Date(NOW).toISOString();

function makeContract(exchange: ExchangeId, symbol: string): NormalizedContract {
  return {
    exchange,
    exchangeSymbol: exchange === 'okx' ? `${symbol}-USDT-SWAP` : `${symbol}USDT`,
    canonicalAssetId: symbol,
    baseCurrency: symbol,
    quoteCurrency: 'USDT',
    settlementCurrency: 'USDT',
    contractType: 'PERPETUAL',
    active: true,
    contractMultiplier: 1,
    contractValueCurrency: symbol,
    quantityUnit: 'BASE',
    quantityNormalized: true,
    tickSize: 0.01,
    quantityStep: 0.1,
    minOrderQty: 0.1,
    maxOrderQty: 100000,
    minNotional: 5,
    verified: true,
    verificationIssues: [],
    source: `${exchange}-test`,
    fetchedAt: ISO,
  };
}

function makeAllFourContracts(symbol: string): NormalizedContract[] {
  return (['binance', 'bybit', 'bitget', 'okx'] as ExchangeId[]).map((ex) => makeContract(ex, symbol));
}

function makeAsset(
  symbol: string,
  marketCap: number | null,
  volume24h = 12_000_000,
  overrides?: Partial<DiscoveredAsset>
): DiscoveredAsset {
  return {
    id: symbol.toLowerCase(),
    symbol,
    name: `${symbol} Token`,
    currentPrice: 10,
    marketCap,
    volume24h,
    marketCapRank: 100,
    priceChange24hPct: 3.2,
    category: 'Unclassified (provider category unavailable)',
    classificationConfidence: 'UNAVAILABLE',
    excluded: false,
    exclusionReasons: [],
    source: 'CoinGecko Public API (/coins/markets)',
    fetchedAt: ISO,
    ...overrides,
  };
}

function makeDescriptor(symbol: string, profile: CandidateProfileTag): AutomatedCandidateDescriptor {
  return {
    canonicalAssetId: symbol,
    assetName: symbol,
    profiles: [profile],
    eligible: true,
    marketCapUsd: profile === 'MAJOR_COINS' ? 100e9 : profile === 'MID_CAP' ? 150e6 : 15e6,
    volume24hUsd: 20_000_000,
    currentPrice: 10,
    priceChange24hPct: 2,
    mappingOutcome: 'MATCHED',
    verifiedExchangeCount: 4,
    requiredExchangeCount: 4,
    verifiedExchanges: ['binance', 'bybit', 'bitget', 'okx'],
    exchangeSymbols: {
      binance: `${symbol}USDT`,
      bybit: `${symbol}USDT`,
      bitget: `${symbol}USDT`,
      okx: `${symbol}-USDT-SWAP`,
    },
    category: 'Unclassified',
    rejectionReasons: [],
    evaluatedAt: ISO,
  };
}

test('3-Profile defaults enable ALL profiles continuously with configurable quotas, concurrency, and pagination', () => {
  const sc = DEFAULT_AUTO_SIGNAL_CONFIG.scanning;
  assert.equal(sc.enabled, true);
  assert.equal(sc.profile, 'ALL');
  assert.equal(sc.maxAssetsPerScan, 18);
  assert.deepEqual(sc.profileQuotas, { major: 5, midCap: 7, microCap: 6 });
  assert.equal(sc.evaluationConcurrency, 3);
  assert.equal(sc.coingeckoPages, 6);
  assert.equal(sc.autoStartOnBoot, true);

  // Validation rejects out-of-range settings
  const bad = validateAutoSignalConfig({
    scanning: {
      maxAssetsPerScan: 999,
      profileQuotas: { major: 0, midCap: 0, microCap: 0 },
      evaluationConcurrency: 20,
      coingeckoPages: 25,
    },
  });
  assert.equal(bad.valid, false);
  assert.ok(bad.errors.length >= 4);

  // Valid higher capacity accepted cleanly
  const good = validateAutoSignalConfig({
    scanning: {
      profile: 'ALL',
      enabled: true,
      maxAssetsPerScan: 45,
      profileQuotas: { major: 5, midCap: 20, microCap: 20 },
      evaluationConcurrency: 4,
      coingeckoPages: 8,
    },
  });
  assert.equal(good.valid, true);
  assert.equal(good.config.scanning.maxAssetsPerScan, 45);
});

test('buildAutomatedCandidateUniverse builds strictly disjoint Major, Mid-Cap, and Micro-Cap queues with fair capped selection', () => {
  const assets: DiscoveredAsset[] = [
    makeAsset('BTC', 1.8e12, 30e9, { id: 'bitcoin', marketCapRank: 1 }),
    makeAsset('ETH', 350e9, 15e9, { id: 'ethereum', marketCapRank: 2 }),
    makeAsset('XRP', 120e9, 5e9, { id: 'ripple', marketCapRank: 3 }),
    makeAsset('SOL', 90e9, 4e9, { id: 'solana', marketCapRank: 4 }),
    makeAsset('BNB', 85e9, 2e9, { id: 'binancecoin', marketCapRank: 5 }),
    // Mid-cap ($50M - $500M) including exact $50M boundary
    makeAsset('BOUND50', 50_000_000, 12_000_000),
    makeAsset('MIDA', 120_000_000, 18_000_000),
    makeAsset('MIDB', 300_000_000, 22_000_000),
    // Micro-cap ($1M - $50M)
    makeAsset('MICA', 10_000_000, 9_000_000),
    makeAsset('MICB', 25_000_000, 11_000_000),
    makeAsset('MICC', 40_000_000, 14_000_000),
  ];

  const allContracts = assets.flatMap((a) => makeAllFourContracts(a.symbol));

  const res = buildAutomatedCandidateUniverse({
    discoveredAssets: assets,
    allContracts,
    config: {
      ...DEFAULT_AUTO_SIGNAL_CONFIG,
      scanning: {
        ...DEFAULT_AUTO_SIGNAL_CONFIG.scanning,
        profile: 'ALL',
        maxAssetsPerScan: 6, // Intentionally tight: MUST still include all 3 profiles!
        profileQuotas: { major: 2, midCap: 2, microCap: 2 },
      },
    },
    coingeckoPagesFetched: 6,
    nowMs: NOW,
  });

  assert.ok(res.profileQueues);
  const q = res.profileQueues!;
  assert.equal(q.major.length, 5);
  assert.equal(q.midCap.length, 3);
  assert.equal(q.microCap.length, 3);

  // Zero duplicate canonical assets across queues (BOUND50 lives in midCap ONLY)
  const seen = new Set<string>();
  for (const item of [...q.major, ...q.midCap, ...q.microCap]) {
    assert.equal(seen.has(item.canonicalAssetId), false, `Duplicate asset across queues: ${item.canonicalAssetId}`);
    seen.add(item.canonicalAssetId);
  }
  assert.equal(seen.size, 11);

  // Even with maxAssetsPerScan=6 and 5 majors, eligibleCandidates MUST include Major, Mid-Cap, and Micro-Cap
  const capped = res.eligibleCandidates;
  assert.equal(capped.length, 6);
  assert.ok(capped.some((c) => c.profiles.includes('MAJOR_COINS')), 'MAJOR missing from capped selection');
  assert.ok(capped.some((c) => c.profiles.includes('MID_CAP')), 'MID_CAP starved out');
  assert.ok(capped.some((c) => c.profiles.includes('MICRO_CAP')), 'MICRO_CAP starved out');
  assert.equal(res.coingeckoPagesFetched, 6);
  assert.equal(res.signal_approved, false);
  assert.equal(res.execution_enabled, false);
});

test('selectFairThreeProfileQueue prevents starvation, rotates every waiting coin, deduplicates, and redistributes empty queues', () => {
  const major = ['BTC', 'ETH', 'XRP', 'SOL', 'BNB', 'ADA', 'AVAX', 'LINK'].map((s) => makeDescriptor(s, 'MAJOR_COINS'));
  const midCap = ['MID1', 'MID2', 'MID3', 'MID4', 'MID5', 'BTC'].map((s) => makeDescriptor(s, 'MID_CAP')); // intentional dup BTC
  const microCap = ['MIC1', 'MIC2', 'MIC3', 'MIC4', 'MIC5'].map((s) => makeDescriptor(s, 'MICRO_CAP'));

  const visited = new Set<string>();
  let cursors = { major: 0, midCap: 0, microCap: 0 };

  for (let cycle = 0; cycle < 5; cycle += 1) {
    const out = selectFairThreeProfileQueue({
      queues: { major, midCap, microCap },
      maxEvaluations: 6,
      quotas: { major: 2, midCap: 2, microCap: 2 },
      cursors,
    });

    assert.equal(out.selected.length, 6);
    const profilesThisCycle = new Set(out.selected.map((s) => s.profile));
    assert.equal(profilesThisCycle.size, 3, `Cycle ${cycle} must evaluate all 3 profiles`);

    if (cycle === 0) {
      assert.ok(
        out.skipped.some((s) => s.canonicalAssetId === 'BTC' && s.reason === 'DEDUPED_ACROSS_PROFILES'),
        'Cross-queue duplicate must be skipped with DEDUPED_ACROSS_PROFILES'
      );
      assert.ok(
        out.skipped.some((s) => s.reason === 'QUEUE_ROTATION_WAITING' || s.reason === 'QUOTA_FULL'),
        'Unpicked coins must record explicit wait reason'
      );
    }

    for (const s of out.selected) visited.add(s.candidate.canonicalAssetId);
    cursors = out.nextCursors;
  }

  // After 5 cycles of 6 slots, every single unique coin across all 3 queues MUST have been evaluated
  for (const sym of [...major, ...midCap, ...microCap].map((x) => x.canonicalAssetId)) {
    assert.ok(visited.has(sym), `Coin ${sym} was starved and never evaluated across 5 cycles`);
  }

  // Empty queue redistribution: if microCap is empty, slots go fairly to major + midCap
  const emptyMicro = selectFairThreeProfileQueue({
    queues: { major: major.slice(0, 4), midCap: midCap.slice(0, 4), microCap: [] },
    maxEvaluations: 6,
    quotas: { major: 2, midCap: 2, microCap: 2 },
    cursors: { major: 0, midCap: 0, microCap: 0 },
  });
  assert.equal(emptyMicro.selected.length, 6);
  assert.equal(emptyMicro.selected.filter((s) => s.profile === 'MAJOR_COINS').length, 3);
  assert.equal(emptyMicro.selected.filter((s) => s.profile === 'MID_CAP').length, 3);
});

test('BackgroundScanWorker auto-starts ALL 3 profiles on fresh boot, respects explicit stop, and records coverage telemetry', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cta-3prof-worker-'));
  setWorkerDataDirForTests(tmpDir);
  setSignalConfigDataDirForTests(tmpDir);
  const worker = new BackgroundScanWorker();

  try {
    // Fresh boot (no worker-state.json): defaults have enabled=true, profile='ALL', autoStartOnBoot=true
    const bootStatus = worker.initializeOnStartup();
    assert.equal(bootStatus.schedulerActive, true, 'Fresh boot must auto-start continuous 3-profile scanner');
    assert.equal(bootStatus.threeProfileCoverage?.allThreeProfilesActive, true);
    assert.equal(bootStatus.executionEnabled, false);
    assert.equal(bootStatus.signalApprovedDefault, false);

    // Run one mocked cycle and verify lastSuccessfulScanAt & 3-profile coverage populate
    worker.setCycleExecutor(async () => ({
      status: 'SUCCESS',
      evaluatedAssets: 18,
      preferredVenuesResolved: 6,
      profileAEligible: 5,
      profileMidCapEligible: 12,
      profileMicroCapEligible: 9,
      allThreeProfilesScanned: true,
      queuesWaiting: { major: 0, midCap: 5, microCap: 3 },
      profileMetrics: {
        MAJOR_COINS: {
          profile: 'MAJOR_COINS',
          active: true,
          discovered: 5,
          eligible: 5,
          rejected: 0,
          queueWaiting: 0,
          evaluated: 5,
          qualified: 0,
          published: 0,
          failedValidations: 5,
          blocked: 0,
          skipped: 0,
          topRejectionReasons: [],
          errors: [],
        },
        MID_CAP: {
          profile: 'MID_CAP',
          active: true,
          discovered: 1500,
          eligible: 12,
          rejected: 4,
          queueWaiting: 5,
          evaluated: 7,
          qualified: 0,
          published: 0,
          failedValidations: 7,
          blocked: 0,
          skipped: 5,
          topRejectionReasons: ['LOW_24H_QUOTE_VOLUME (3)'],
          errors: [],
        },
        MICRO_CAP: {
          profile: 'MICRO_CAP',
          active: true,
          discovered: 1500,
          eligible: 9,
          rejected: 6,
          queueWaiting: 3,
          evaluated: 6,
          qualified: 0,
          published: 0,
          failedValidations: 6,
          blocked: 0,
          skipped: 3,
          topRejectionReasons: ['WASH_TRADING_RISK (2)'],
          errors: [],
        },
      },
      errors: [],
      notes: ['Mock 3-profile cycle ok'],
    }));

    const runRes = await worker.runCycle('MANUAL');
    assert.equal(runRes.executed, true);
    const afterStatus = worker.getStatus();
    assert.ok(afterStatus.lastSuccessfulScanAt, 'lastSuccessfulScanAt must be recorded');
    assert.deepEqual(afterStatus.threeProfileCoverage?.queuesWaiting, { major: 0, midCap: 5, microCap: 3 });
    assert.equal(afterStatus.threeProfileCoverage?.lastProfileMetrics?.MID_CAP.evaluated, 7);
    assert.equal(afterStatus.threeProfileCoverage?.lastProfileMetrics?.MICRO_CAP.evaluated, 6);

    // Explicit pause persists desiredRunning=false and must stay stopped on restart
    worker.stop({ syncConfig: false });
    const restarted = new BackgroundScanWorker();
    const afterRestart = restarted.initializeOnStartup();
    assert.equal(afterRestart.schedulerActive, false, 'Explicitly paused worker must not ignore operator stop');
    restarted.shutdown();
  } finally {
    worker.resetForTests();
    setWorkerDataDirForTests(null);
    setSignalConfigDataDirForTests(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

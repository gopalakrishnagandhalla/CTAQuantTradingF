import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  dispatchResearchAlert,
  getAlertHistory,
  resetAlertsForTests,
  setAlertsDataDirForTests,
} from '../server/engines/alerts.ts';
import { runHistoricalBacktest } from '../server/engines/backtest.ts';
import {
  clearLifecycleMonitorHistoryForTests,
  runSignalLifecycleMonitorCycle,
} from '../server/engines/signalLifecycleMonitor.ts';
import {
  clearSignalNotificationsForTests,
  dispatchAutomatedSignalNotification,
  listSignalNotifications,
  setSignalNotificationsDataDirForTests,
  setSignalTelegramTransportForTests,
} from '../server/engines/signalNotifier.ts';
import { computeStoredTelegramSignalScorecard } from '../server/engines/signalPerformanceEngine.ts';
import { MarketStreamManager, type MinimalWebSocket } from '../server/providers/streamManager.ts';
import {
  DEFAULT_AUTO_SIGNAL_CONFIG,
  setSignalConfigDataDirForTests,
} from '../server/storage/signalConfigStore.ts';
import {
  clearSignalPublicationStoreForTests,
  getPublishedSignalById,
  getSignalStoreSummary,
  listPublishedSignals,
  restoreSignalsFromCloudSnapshot,
  setSignalPublicationDataDirForTests,
} from '../server/storage/signalPublicationStore.ts';
import { BackgroundScanWorker, setWorkerDataDirForTests } from '../server/worker/scanWorker.ts';
import {
  TIMEFRAME_MS,
  type AutoSignalConfig,
  type BacktestConfig,
  type OhlcvCandle,
  type PublishedResearchSignal,
} from '../src/types/market.ts';
import { api } from '../src/utils/api.ts';

function makeTelegramEnabledConfig(): AutoSignalConfig {
  return {
    ...DEFAULT_AUTO_SIGNAL_CONFIG,
    notifications: {
      ...DEFAULT_AUTO_SIGNAL_CONFIG.notifications,
      telegramEnabled: true,
      duplicateSuppression: true,
      alertEvents: {
        ...DEFAULT_AUTO_SIGNAL_CONFIG.notifications.alertEvents,
        NEW_LONG_SIGNAL: true,
      },
    },
  };
}

function makePublishedSignalFixture(overrides: Partial<PublishedResearchSignal> & {
  signalId: string;
  canonicalAssetId: string;
  publishedAtMs: number;
  expiresAtMs?: number;
}): PublishedResearchSignal {
  const pubIso = new Date(overrides.publishedAtMs).toISOString();
  const expIso = new Date(overrides.expiresAtMs ?? overrides.publishedAtMs + 60 * 60_000).toISOString();
  const cdIso = new Date(overrides.publishedAtMs + 30 * 60_000).toISOString();
  return {
    signalId: overrides.signalId,
    pipelineRunId: 'PIPE-AUDIT-TEST',
    verificationId: 'VER-AUDIT-TEST',
    configVersion: 1,
    configHash: 'audit-hash',
    canonicalAssetId: overrides.canonicalAssetId,
    assetName: overrides.canonicalAssetId,
    profiles: ['MAJOR_COINS'],
    preferredExchange: 'okx',
    preferredSymbol: `${overrides.canonicalAssetId}-USDT-SWAP`,
    timeframe: '15m',
    direction: 'LONG',
    state: overrides.state ?? 'PUBLISHED',
    publishedAt: pubIso,
    expiresAt: expIso,
    cooldownUntil: cdIso,
    updatedAt: overrides.updatedAt ?? pubIso,
    referenceEntry: 100.5,
    entryZoneLow: 100.0,
    entryZoneHigh: 101.0,
    entryTrigger: 'LONG zone [100.0 - 101.0]',
    invalidationPrice: 97.5,
    stopLossReference: 97.0,
    stopDistancePct: 3.48,
    targets: [
      {
        level: 'T1',
        label: 'Target 1 (1.0R)',
        price: 104.0,
        rrMultiple: 1.0,
        distancePct: 3.48,
        basis: 'RISK_MULTIPLE_PROJECTION',
        structuralRef: null,
        verified: true,
      },
      {
        level: 'T2',
        label: 'Target 2 (2.0R)',
        price: 107.5,
        rrMultiple: 2.0,
        distancePct: 6.97,
        basis: 'RISK_MULTIPLE_PROJECTION',
        structuralRef: null,
        verified: true,
      },
      {
        level: 'T3',
        label: 'Target 3 (3.0R)',
        price: 111.0,
        rrMultiple: 3.0,
        distancePct: 10.45,
        basis: 'RISK_MULTIPLE_PROJECTION',
        structuralRef: null,
        verified: true,
      },
    ],
    primaryTargetPrice: 111.0,
    riskRewardRatio: 3.0,
    spreadBps: 0.4,
    estimatedSlippageBps: 0.2,
    adverseFundingCostBps: 0.0,
    mtfStatus: 'ALIGNED',
    confluenceAligned: 5,
    retestObserved: true,
    rationale: ['Audit test fixture'],
    invalidationConditions: ['Price reaches SL'],
    entryObservedAt: overrides.entryObservedAt ?? null,
    entryObservedPrice: overrides.entryObservedPrice ?? null,
    targetsObserved: overrides.targetsObserved ?? [],
    resolvedOutcome: overrides.resolvedOutcome ?? null,
    stateHistory: overrides.stateHistory ?? [
      {
        fromState: null,
        toState: overrides.state ?? 'PUBLISHED',
        at: pubIso,
        reason: 'Published fixture',
        observedPrice: 100.5,
        candleTime: overrides.publishedAtMs,
      },
    ],
    disclaimer: 'RESEARCH TEST ONLY',
    signal_approved: false,
    execution_enabled: false,
  };
}

test('Audit Correctness: concurrent dispatchAutomatedSignalNotification with same dedupeKey serializes cleanly with 1 send and 0 lost records', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cta-audit-notif-'));
  setSignalNotificationsDataDirForTests(dir);
  setSignalConfigDataDirForTests(dir);
  clearSignalNotificationsForTests();

  let transportCalls = 0;
  setSignalTelegramTransportForTests(async () => {
    transportCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 25));
    return { ok: true, error: null };
  });

  try {
    const cfg = makeTelegramEnabledConfig();
    const nowMs = Date.UTC(2026, 7, 1, 12, 0, 0);
    const payload = {
      eventType: 'NEW_LONG_SIGNAL' as const,
      dedupeKey: 'SIG_PUB:SIG-RACE-1:NEW_LONG_SIGNAL',
      signalId: 'SIG-RACE-1',
      canonicalAssetId: 'BTC',
      exchange: 'okx' as const,
      exchangeSymbol: 'BTC-USDT-SWAP',
      timeframe: '15m' as const,
      direction: 'LONG' as const,
      headline: 'BTC LONG race test',
      details: ['Concurrent dispatch test'],
      config: cfg,
      nowMs,
    };

    const [r1, r2] = await Promise.all([
      dispatchAutomatedSignalNotification(payload),
      dispatchAutomatedSignalNotification(payload),
    ]);

    assert.equal(transportCalls, 1);
    const statuses = [r1.deliveryStatus, r2.deliveryStatus].sort();
    assert.deepEqual(statuses, ['DELIVERED', 'SUPPRESSED_DUPLICATE']);

    const stored = listSignalNotifications({ limit: 50 });
    assert.equal(stored.notifications.length, 2);
  } finally {
    setSignalTelegramTransportForTests(null);
    clearSignalNotificationsForTests();
    setSignalNotificationsDataDirForTests(null);
    setSignalConfigDataDirForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Audit Correctness: concurrent dispatchResearchAlert with same dedupeKey serializes cooldown and preserves both audit entries', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cta-audit-alerts-'));
  setAlertsDataDirForTests(dir);
  resetAlertsForTests();

  try {
    const nowMs = Date.UTC(2026, 7, 1, 12, 0, 0);
    const [a1, a2] = await Promise.all([
      dispatchResearchAlert({
        type: 'NEW_RESEARCH_CANDIDATE',
        canonicalAssetId: 'ETH',
        exchange: 'bybit',
        exchangeSymbol: 'ETHUSDT',
        summary: 'Concurrent research alert 1',
        cooldownSec: 300,
        deliverTelegram: false,
        nowMs,
      }),
      dispatchResearchAlert({
        type: 'NEW_RESEARCH_CANDIDATE',
        canonicalAssetId: 'ETH',
        exchange: 'bybit',
        exchangeSymbol: 'ETHUSDT',
        summary: 'Concurrent research alert 2',
        cooldownSec: 300,
        deliverTelegram: false,
        nowMs,
      }),
    ]);

    const statuses = [a1.deliveryStatus, a2.deliveryStatus].sort();
    assert.deepEqual(statuses, ['LOGGED', 'SUPPRESSED_COOLDOWN']);
    assert.equal(getAlertHistory().length, 2);
  } finally {
    resetAlertsForTests();
    setAlertsDataDirForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Audit Correctness: BackgroundScanWorker never steals its own active same-PID RUNNING lock even after TTL window', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cta-audit-worker-'));
  setWorkerDataDirForTests(dir);
  setSignalConfigDataDirForTests(dir);

  try {
    const worker = new BackgroundScanWorker();
    let overlapAttempt: { acquired: boolean; recoveredStale: boolean } | null = null;
    let renewSucceeded = false;

    worker.setCycleExecutor(async () => {
      // Simulate time advancing well beyond the 180s LOCK_TTL_MS while this same-PID cycle is actively RUNNING
      const futureMs = Date.now() + 600_000;
      const attempt = worker.acquireLock(futureMs);
      overlapAttempt = { acquired: attempt.acquired, recoveredStale: attempt.recoveredStale };
      if (attempt.lock) {
        renewSucceeded = worker.renewLock(attempt.lock.lockId, futureMs);
      }
      return {
        status: 'SUCCESS',
        evaluatedAssets: 1,
        preferredVenuesResolved: 1,
        errors: [],
        notes: ['Active lock test'],
      };
    });

    const cycleRes = await worker.runCycle('MANUAL');
    assert.equal(cycleRes.executed, true);
    assert.equal(cycleRes.skippedLocked, false);
    assert.deepEqual(overlapAttempt, { acquired: false, recoveredStale: false });
    assert.equal(renewSucceeded, true);
  } finally {
    setWorkerDataDirForTests(null);
    setSignalConfigDataDirForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Audit Correctness: pure signal reads do not mutate disk and lifecycle monitor evaluates pre-expiry candle before expiring stale signals', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cta-audit-lifecycle-'));
  setSignalPublicationDataDirForTests(dir);
  setSignalNotificationsDataDirForTests(dir);
  setSignalConfigDataDirForTests(dir);
  clearSignalPublicationStoreForTests();
  clearSignalNotificationsForTests();
  clearLifecycleMonitorHistoryForTests();

  try {
    const t0 = Date.UTC(2026, 7, 1, 10, 0, 0);
    const tfMs = TIMEFRAME_MS['15m'];
    const expiresAtMs = t0 + 60 * 60_000; // 11:00Z
    const checkNowMs = t0 + 90 * 60_000; // 11:30Z (after expiry wall clock)

    const filledSig = makePublishedSignalFixture({
      signalId: 'SIG-FILL-BEFORE-EXP',
      canonicalAssetId: 'SOL',
      publishedAtMs: t0,
      expiresAtMs,
    });
    const missedSig = makePublishedSignalFixture({
      signalId: 'SIG-MISS-AFTER-EXP',
      canonicalAssetId: 'AVAX',
      publishedAtMs: t0,
      expiresAtMs,
    });

    restoreSignalsFromCloudSnapshot([filledSig, missedSig]);

    // 1. Pure reads MUST NOT mutate PUBLISHED -> EXPIRED on disk
    const listed = listPublishedSignals({ nowMs: checkNowMs });
    assert.equal(listed.signals.length, 2);
    assert.equal(getPublishedSignalById('SIG-FILL-BEFORE-EXP', checkNowMs)?.state, 'PUBLISHED');
    assert.equal(getSignalStoreSummary(checkNowMs).activeSignalsCount, 2);

    // 2. Closed candle at t0 + 30m (10:30Z -> closeTime 10:45Z < expiresAt 11:00Z) triggers SOL entry; AVAX receives no entry candle
    const solEntryCandle: OhlcvCandle = {
      openTime: t0 + 2 * tfMs,
      closeTime: t0 + 3 * tfMs,
      open: 101.4,
      high: 101.6,
      low: 100.3,
      close: 101.2,
      volume: 1000,
      quoteVolume: 101200,
      isClosed: true,
    };

    const run = await runSignalLifecycleMonitorCycle({
      nowMs: checkNowMs,
      candleFetcher: async (_ex, symbol) => {
        if (symbol.startsWith('SOL')) {
          return { candles: [solEntryCandle], error: null };
        }
        return {
          candles: [
            {
              openTime: t0 + 2 * tfMs,
              closeTime: t0 + 3 * tfMs,
              open: 105.0,
              high: 106.0,
              low: 104.5,
              close: 105.5,
              volume: 1000,
              quoteVolume: 105500,
              isClosed: true,
            },
          ],
          error: null,
        };
      },
    });

    assert.equal(getPublishedSignalById('SIG-FILL-BEFORE-EXP')?.state, 'ACTIVE_MONITORING');
    assert.equal(getPublishedSignalById('SIG-MISS-AFTER-EXP')?.state, 'EXPIRED');
    assert.equal(run.expiredCount, 1);
  } finally {
    clearLifecycleMonitorHistoryForTests();
    clearSignalNotificationsForTests();
    clearSignalPublicationStoreForTests();
    setSignalPublicationDataDirForTests(null);
    setSignalNotificationsDataDirForTests(null);
    setSignalConfigDataDirForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Audit Correctness: scorecard reads beyond 200 stored signals up to 1000-signal store capacity', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cta-audit-scorecard-'));
  setSignalPublicationDataDirForTests(dir);
  setSignalNotificationsDataDirForTests(dir);
  setSignalConfigDataDirForTests(dir);
  clearSignalPublicationStoreForTests();
  clearSignalNotificationsForTests();

  try {
    const baseMs = Date.UTC(2026, 7, 1, 0, 0, 0);
    const batch: PublishedResearchSignal[] = [];
    for (let i = 0; i < 220; i += 1) {
      const pubMs = baseMs + i * 60_000;
      batch.push(
        makePublishedSignalFixture({
          signalId: `SIG-SC-${String(i).padStart(3, '0')}`,
          canonicalAssetId: `ASSET${i}`,
          publishedAtMs: pubMs,
          state: 'TARGET_3_OBSERVED',
          entryObservedAt: new Date(pubMs + 10_000).toISOString(),
          entryObservedPrice: 100.5,
          targetsObserved: ['T1', 'T2', 'T3'],
          resolvedOutcome: 'TARGET_3',
          updatedAt: new Date(pubMs + 30_000).toISOString(),
        })
      );
    }

    restoreSignalsFromCloudSnapshot(batch);
    const scorecard = computeStoredTelegramSignalScorecard({
      scope: 'ALL_AUTOMATED',
      nowMs: baseMs + 300 * 60_000,
    });
    assert.equal(scorecard.counts.closedDecisiveTotal, 220);
  } finally {
    clearSignalNotificationsForTests();
    clearSignalPublicationStoreForTests();
    setSignalPublicationDataDirForTests(null);
    setSignalNotificationsDataDirForTests(null);
    setSignalConfigDataDirForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Audit Correctness: OUT_OF_SAMPLE backtest reports strictly out-of-sample trades in primary result', () => {
  const startMs = Date.UTC(2026, 4, 1, 0, 0, 0);
  const step = TIMEFRAME_MS['1h'];
  const candles: OhlcvCandle[] = [];
  let price = 100;
  for (let i = 0; i < 300; i += 1) {
    const cycle = i % 16;
    const delta = cycle < 11 ? 0.95 : -0.45;
    const open = price;
    const close = Math.max(20, open + delta);
    const openTime = startMs + i * step;
    candles.push({
      openTime,
      closeTime: openTime + step - 1,
      open,
      high: Math.max(open, close) + 0.65,
      low: Math.max(10, Math.min(open, close) - 0.55),
      close,
      volume: 1500,
      quoteVolume: 1500 * close,
      isClosed: true,
    });
    price = close;
  }

  const config: BacktestConfig = {
    exchange: 'bybit',
    exchangeSymbol: 'BTCUSDT',
    timeframe: '1h',
    dataSource: 'PERSISTENT_STORE',
    startTime: null,
    endTime: null,
    initialCapitalUsdt: 10_000,
    riskPerTradePct: 1,
    riskRewardRatio: 2.5,
    feeBpsPerSide: 5,
    spreadBps: 4,
    slippageBps: 5,
    fundingBpsPer8h: 1,
    mode: 'OUT_OF_SAMPLE',
    inSampleRatio: 0.7,
    walkForwardWindowsCount: 3,
  };

  const result = runHistoricalBacktest(candles, config, Date.UTC(2026, 5, 1, 0, 0, 0), {
    dataSource: 'PERSISTENT_STORE',
    storedDatasetCandleCount: candles.length,
  });

  assert.equal(result.status, 'COMPLETED');
  assert.ok(result.outOfSample);
  assert.equal(result.overall.tradeCount, result.outOfSample.tradeCount);
  assert.ok(result.trades.every((t) => t.segment === 'OUT_OF_SAMPLE'));
});

test('Audit Correctness: MarketStreamManager.ensureAssetsSubscribed subscribes incrementally without closing existing connected sockets', () => {
  const createdSockets: Array<{
    url: string;
    sent: string[];
    closedCount: number;
    emitOpen: () => void;
    ws: MinimalWebSocket;
  }> = [];

  const manager = new MarketStreamManager((url) => {
    const listeners: Record<string, Array<(ev: unknown) => void>> = {};
    const sent: string[] = [];
    const holder = {
      url,
      sent,
      closedCount: 0,
      emitOpen: () => {
        ws.readyState = 1;
        for (const fn of listeners.open ?? []) fn({});
      },
      ws: null as unknown as MinimalWebSocket,
    };
    const ws: MinimalWebSocket = {
      readyState: 0,
      send: (data: string) => {
        sent.push(data);
      },
      close: () => {
        holder.closedCount += 1;
        ws.readyState = 3;
      },
      addEventListener: (type, listener) => {
        listeners[type] = listeners[type] ?? [];
        listeners[type].push(listener);
      },
    };
    holder.ws = ws;
    createdSockets.push(holder);
    return ws;
  });

  try {
    manager.start({ exchanges: ['okx'], canonicalAssets: ['BTC'] });
    assert.equal(createdSockets.length, 1);
    createdSockets[0].emitOpen();
    assert.equal(createdSockets[0].sent.length, 1);

    const status = manager.ensureAssetsSubscribed(['ETH'], ['okx']);
    assert.equal(createdSockets.length, 1);
    assert.equal(createdSockets[0].closedCount, 0);
    assert.equal(createdSockets[0].sent.length, 2);

    const deltaPayload = JSON.parse(createdSockets[0].sent[1]) as {
      op: string;
      args: Array<{ channel: string; instId: string }>;
    };
    assert.equal(deltaPayload.op, 'subscribe');
    assert.deepEqual(deltaPayload.args, [{ channel: 'tickers', instId: 'ETH-USDT-SWAP' }]);

    const okxHealth = status.exchanges.find((e) => e.exchange === 'okx');
    assert.deepEqual(okxHealth?.subscribedSymbols.sort(), ['BTC-USDT-SWAP', 'ETH-USDT-SWAP']);
  } finally {
    manager.stop();
  }
});

test('Audit Correctness: frontend chart and digest URL helpers never produce /api/api/ double prefixes', () => {
  assert.equal(
    api.getSignalChartUrl('/api', 'SIG-1'),
    '/api/signals/published/SIG-1/chart.png'
  );
  assert.equal(
    api.getSignalChartUrl('/api/', 'SIG-1'),
    '/api/signals/published/SIG-1/chart.png'
  );
  assert.equal(
    api.getTestChartUrl('/api', 'LONG'),
    '/api/signals/notifications/test-chart.png?direction=LONG'
  );
  const digestUrl = api.getPerformanceDigestCardUrl('/api', {
    period: 'DAILY',
    scope: 'ALL_AUTOMATED',
  });
  assert.ok(digestUrl.startsWith('/api/signals/digest/card.png?'));
  assert.equal(digestUrl.includes('/api/api/'), false);
});

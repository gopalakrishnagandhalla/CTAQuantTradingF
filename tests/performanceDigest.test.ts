import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildPerformanceDigestReport,
  checkAndDispatchScheduledDigests,
  getUtcDateKey,
  getUtcIsoWeekKey,
  loadDigestScheduleState,
  renderPerformanceDigestCardPng,
  setDigestDataDirForTests,
} from '../server/engines/performanceDigest.ts';
import {
  clearSignalNotificationsForTests,
  setSignalNotificationsDataDirForTests,
  setSignalTelegramTransportForTests,
  type TelegramTransportOptions,
} from '../server/engines/signalNotifier.ts';
import {
  saveAutoSignalConfig,
  setSignalConfigDataDirForTests,
} from '../server/storage/signalConfigStore.ts';
import {
  clearSignalPublicationStoreForTests,
  restoreSignalsFromCloudSnapshot,
  setSignalPublicationDataDirForTests,
} from '../server/storage/signalPublicationStore.ts';
import type {
  PublishedResearchSignal,
  SignalNotificationRecord,
} from '../src/types/market.ts';

function makeSignal(params: {
  signalId: string;
  asset: string;
  direction: 'LONG' | 'SHORT';
  state: PublishedResearchSignal['state'];
  resolvedOutcome: PublishedResearchSignal['resolvedOutcome'];
  publishedAt: string;
  updatedAt: string;
  targetsObserved?: Array<'T1' | 'T2' | 'T3'>;
}): PublishedResearchSignal {
  const isLong = params.direction === 'LONG';
  return {
    signalId: params.signalId,
    pipelineRunId: 'PIPE-DIGEST-TEST',
    verificationId: 'VER-DIGEST-TEST',
    configVersion: 1,
    configHash: 'digesthash01',
    canonicalAssetId: params.asset,
    assetName: params.asset,
    preferredExchange: 'okx',
    preferredSymbol: `${params.asset}-USDT-SWAP`,
    profiles: ['MAJOR_COINS'],
    timeframe: '15m',
    direction: params.direction,
    state: params.state,
    publishedAt: params.publishedAt,
    updatedAt: params.updatedAt,
    expiresAt: '2026-12-20T00:00:00.000Z',
    cooldownUntil: '2026-12-16T05:00:00.000Z',
    entryZoneLow: 99,
    entryZoneHigh: 101,
    referenceEntry: 100,
    entryTrigger: 'Synthetic entry zone',
    invalidationPrice: isLong ? 98.5 : 101.5,
    stopLossReference: isLong ? 98 : 102,
    stopDistancePct: 2.0,
    primaryTargetPrice: isLong ? 106 : 94,
    riskRewardRatio: 3.0,
    targets: [
      {
        level: 'T1',
        label: 'T1 (1R)',
        price: isLong ? 102 : 98,
        distancePct: 2.0,
        rrMultiple: 1.0,
        basis: 'RISK_MULTIPLE_PROJECTION',
        structuralRef: null,
        verified: true,
      },
      {
        level: 'T2',
        label: 'T2 (2R)',
        price: isLong ? 104 : 96,
        distancePct: 4.0,
        rrMultiple: 2.0,
        basis: 'RISK_MULTIPLE_PROJECTION',
        structuralRef: null,
        verified: true,
      },
      {
        level: 'T3',
        label: 'T3 (3R)',
        price: isLong ? 106 : 94,
        distancePct: 6.0,
        rrMultiple: 3.0,
        basis: 'RISK_MULTIPLE_PROJECTION',
        structuralRef: null,
        verified: true,
      },
    ],
    mtfStatus: 'ALIGNED',
    confluenceAligned: 4,
    retestObserved: true,
    rationale: ['Synthetic digest test signal'],
    invalidationConditions: ['Synthetic invalidation'],
    stateHistory: [
      {
        fromState: null,
        toState: 'PUBLISHED',
        at: params.publishedAt,
        reason: 'Synthetic seed',
      },
    ],
    lastMonitoredAt: params.updatedAt,
    entryObservedAt: params.publishedAt,
    entryObservedPrice: 100,
    targetsObserved: params.targetsObserved ?? [],
    highestObservedPrice: isLong ? 106 : 100,
    lowestObservedPrice: isLong ? 98 : 94,
    resolvedOutcome: params.resolvedOutcome,
    spreadBps: 2,
    estimatedSlippageBps: 3,
    adverseFundingCostBps: 1,
    disclaimer: 'SYNTHETIC TEST FIXTURE ONLY',
    signal_approved: false,
    execution_enabled: false,
  };
}

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function setupTempEnv(): string {
  const dir = makeTempDir('ctaquant-digest-');
  setSignalConfigDataDirForTests(dir);
  setSignalPublicationDataDirForTests(dir);
  setSignalNotificationsDataDirForTests(dir);
  setDigestDataDirForTests(dir);
  clearSignalPublicationStoreForTests();
  clearSignalNotificationsForTests();
  return dir;
}

function teardownTempEnv(dir: string): void {
  setSignalTelegramTransportForTests(null);
  setSignalConfigDataDirForTests(null);
  setSignalPublicationDataDirForTests(null);
  setSignalNotificationsDataDirForTests(null);
  setDigestDataDirForTests(null);
  fs.rmSync(dir, { recursive: true, force: true });
}

test('performance digest computes accurate 24h Daily vs 7d Weekly windows and zero-fabrication empty state', () => {
  const dir = setupTempEnv();
  try {
    const nowMs = Date.parse('2026-12-16T12:00:00.000Z');
    const signals: PublishedResearchSignal[] = [
      // Closed within last 24h: T3 win (+2.0R conservative)
      makeSignal({
        signalId: 'SIG-D-1',
        asset: 'BTC',
        direction: 'LONG',
        state: 'TARGET_3_OBSERVED',
        resolvedOutcome: 'TARGET_3',
        publishedAt: '2026-12-16T04:00:00.000Z',
        updatedAt: '2026-12-16T08:00:00.000Z',
        targetsObserved: ['T1', 'T2', 'T3'],
      }),
      // Closed 3 days ago (inside 7d Weekly, outside 24h Daily): Stop-Loss (-1.0R)
      makeSignal({
        signalId: 'SIG-W-1',
        asset: 'ETH',
        direction: 'SHORT',
        state: 'STOP_LOSS_OBSERVED',
        resolvedOutcome: 'STOP_LOSS',
        publishedAt: '2026-12-13T08:00:00.000Z',
        updatedAt: '2026-12-13T11:00:00.000Z',
        targetsObserved: [],
      }),
      // Closed 15 days ago (outside both 24h and 7d, visible only in All-Time)
      makeSignal({
        signalId: 'SIG-OLD-1',
        asset: 'SOL',
        direction: 'LONG',
        state: 'TARGET_3_OBSERVED',
        resolvedOutcome: 'TARGET_3',
        publishedAt: '2026-12-01T08:00:00.000Z',
        updatedAt: '2026-12-01T12:00:00.000Z',
        targetsObserved: ['T1', 'T2', 'T3'],
      }),
    ];
    const notifications: SignalNotificationRecord[] = [];

    const daily = buildPerformanceDigestReport(signals, notifications, {
      period: 'DAILY',
      riskPerSignalUsdt: 100,
      nowMs,
    });
    assert.equal(daily.periodScorecard.counts.closedDecisiveTotal, 1);
    assert.equal(daily.periodScorecard.headline.hitRatePct, 100);
    assert.equal(daily.periodScorecard.headline.totalPnlR, 2.0);
    assert.equal(daily.periodScorecard.headline.totalBenchmarkPnlUsdt, 200);
    assert.equal(daily.allTimeScorecard.counts.closedDecisiveTotal, 3);
    assert.equal(daily.signal_approved, false);
    assert.equal(daily.execution_enabled, false);

    const weekly = buildPerformanceDigestReport(signals, notifications, {
      period: 'WEEKLY',
      riskPerSignalUsdt: 100,
      nowMs,
    });
    assert.equal(weekly.periodScorecard.counts.closedDecisiveTotal, 2);
    assert.equal(weekly.periodScorecard.headline.hitRatePct, 50);
    assert.equal(weekly.periodScorecard.headline.totalPnlR, 1.0);
    assert.equal(weekly.periodScorecard.headline.totalBenchmarkPnlUsdt, 100);

    // Empty window produces strict null -> N/A without fabricated numbers
    const emptyDaily = buildPerformanceDigestReport([], [], {
      period: 'DAILY',
      nowMs,
    });
    assert.equal(emptyDaily.periodScorecard.counts.closedDecisiveTotal, 0);
    assert.equal(emptyDaily.periodScorecard.headline.hitRatePct, null);
    assert.equal(emptyDaily.periodScorecard.headline.totalPnlR, null);
    assert.ok(emptyDaily.captionHtml.includes('N/A (0 closed in window)'));
    assert.ok(emptyDaily.captionHtml.length <= 1020);
    assert.ok(emptyDaily.captionHtml.includes('signal_approved=false'));
  } finally {
    teardownTempEnv(dir);
  }
});

test('renderPerformanceDigestCardPng produces a valid high-DPI PNG buffer', () => {
  const dir = setupTempEnv();
  try {
    const nowMs = Date.parse('2026-12-16T12:00:00.000Z');
    const report = buildPerformanceDigestReport(
      [
        makeSignal({
          signalId: 'SIG-PNG-1',
          asset: 'BTC',
          direction: 'LONG',
          state: 'TARGET_3_OBSERVED',
          resolvedOutcome: 'TARGET_3',
          publishedAt: '2026-12-16T02:00:00.000Z',
          updatedAt: '2026-12-16T07:00:00.000Z',
          targetsObserved: ['T1', 'T2', 'T3'],
        }),
      ],
      [],
      { period: 'DAILY', nowMs }
    );

    const rendered = renderPerformanceDigestCardPng(report);
    assert.equal(rendered.width, 1200);
    assert.equal(rendered.height, 680);
    assert.ok(rendered.pngBuffer.length > 10_000);
    // PNG magic bytes: 89 50 4E 47 0D 0A 1A 0A
    assert.equal(rendered.pngBuffer.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.ok(rendered.svg.includes('signal_approved=false'));
  } finally {
    teardownTempEnv(dir);
  }
});

test('scheduled UTC daily & weekly digest dispatches with photo card and strictly deduplicates repeats', async () => {
  const dir = setupTempEnv();
  const prevBotToken = process.env.TELEGRAM_BOT_TOKEN;
  const prevChannelId = process.env.TELEGRAM_CHANNEL_ID;
  process.env.TELEGRAM_BOT_TOKEN = 'test-bot-token';
  process.env.TELEGRAM_CHANNEL_ID = '@ctaquant_test_channel';

  const sentPayloads: Array<{ message: string; hasPhoto: boolean; photoSize: number }> = [];
  setSignalTelegramTransportForTests(
    async (message: string, opts?: TelegramTransportOptions) => {
      sentPayloads.push({
        message,
        hasPhoto: Boolean(opts?.photoPng && opts.photoPng.length > 0),
        photoSize: opts?.photoPng?.length ?? 0,
      });
      return { ok: true, error: null };
    }
  );

  try {
    // Seed a published signal directly via store restore helper
    restoreSignalsFromCloudSnapshot([
      makeSignal({
        signalId: 'SIG-SEED-1',
        asset: 'BTC',
        direction: 'LONG',
        state: 'TARGET_3_OBSERVED',
        resolvedOutcome: 'TARGET_3',
        publishedAt: '2026-12-16T01:00:00.000Z',
        updatedAt: '2026-12-16T05:00:00.000Z',
        targetsObserved: ['T1', 'T2', 'T3'],
      }),
    ]);

    // 2026-12-16 is a Wednesday (UTC day 3)
    const nowMs = Date.parse('2026-12-16T09:30:00.000Z');
    const saved = saveAutoSignalConfig({
      notifications: {
        telegramEnabled: true,
        duplicateSuppression: true,
        digest: {
          dailyEnabled: true,
          dailyHourUtc: 8,
          weeklyEnabled: true,
          weeklyDayUtc: 3, // Wednesday
          weeklyHourUtc: 9,
          riskPerSignalUsdt: 250,
          scope: 'ALL_AUTOMATED',
          includeZeroActivity: true,
        },
      },
    });
    assert.equal(saved.ok, true);

    const firstRun = await checkAndDispatchScheduledDigests(nowMs);
    assert.equal(firstRun.dailyDispatched, true);
    assert.equal(firstRun.weeklyDispatched, true);
    assert.equal(sentPayloads.length, 2);
    assert.equal(sentPayloads[0].hasPhoto, true);
    assert.equal(sentPayloads[1].hasPhoto, true);
    assert.ok(sentPayloads[0].message.length <= 1020);
    assert.ok(sentPayloads[1].message.length <= 1020);

    const state = loadDigestScheduleState();
    assert.equal(state.lastDailySentDateUtc, getUtcDateKey(nowMs));
    assert.equal(state.lastWeeklySentWeekUtc, getUtcIsoWeekKey(nowMs));

    // Re-running 5 minutes later in same UTC day & ISO week must strictly skip duplicate sends
    const secondRun = await checkAndDispatchScheduledDigests(nowMs + 5 * 60_000);
    assert.equal(secondRun.dailyDispatched, false);
    assert.equal(secondRun.weeklyDispatched, false);
    assert.equal(sentPayloads.length, 2);
  } finally {
    if (prevBotToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = prevBotToken;
    if (prevChannelId === undefined) delete process.env.TELEGRAM_CHANNEL_ID;
    else process.env.TELEGRAM_CHANNEL_ID = prevChannelId;
    teardownTempEnv(dir);
  }
});

test('saveAutoSignalConfig validates digest UTC bounds and riskPerSignalUsdt', () => {
  const dir = setupTempEnv();
  try {
    const invalidHour = saveAutoSignalConfig({
      notifications: {
        digest: {
          dailyHourUtc: 25,
        },
      },
    });
    assert.equal(invalidHour.ok, false);
    assert.ok(invalidHour.errors.some((e) => e.includes('dailyHourUtc')));

    const invalidRisk = saveAutoSignalConfig({
      notifications: {
        digest: {
          riskPerSignalUsdt: 2,
        },
      },
    });
    assert.equal(invalidRisk.ok, false);
    assert.ok(invalidRisk.errors.some((e) => e.includes('riskPerSignalUsdt')));
  } finally {
    teardownTempEnv(dir);
  }
});

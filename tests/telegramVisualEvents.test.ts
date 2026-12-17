import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import test from 'node:test';
import type {
  AutoSignalConfig,
  LifecycleTransitionEvent,
  OhlcvCandle,
  PublishedResearchSignal,
  TelegramVisualEventKind,
} from '../src/types/market.ts';
import {
  dispatchPerformanceDigest,
  setDigestDataDirForTests,
} from '../server/engines/performanceDigest.ts';
import { renderSignalChartPng } from '../server/engines/signalChartRenderer.ts';
import { evaluateSignalLifecycleFromCandles } from '../server/engines/signalLifecycleMonitor.ts';
import {
  clearSignalNotificationsForTests,
  dispatchLifecycleTransitionAlerts,
  dispatchPublishedSignalAlerts,
  formatLifecycleSignalPost,
  listSignalNotifications,
  retrySignalNotification,
  setSignalNotificationsDataDirForTests,
  setSignalTelegramTransportForTests,
  setTelegramHttpSendersForTests,
} from '../server/engines/signalNotifier.ts';
import { DEFAULT_AUTO_SIGNAL_CONFIG } from '../server/storage/signalConfigStore.ts';
import {
  clearSignalPublicationStoreForTests,
  setSignalPublicationDataDirForTests,
} from '../server/storage/signalPublicationStore.ts';

function makeConfig(telegramEnabled = true): AutoSignalConfig {
  return {
    ...DEFAULT_AUTO_SIGNAL_CONFIG,
    notifications: {
      ...DEFAULT_AUTO_SIGNAL_CONFIG.notifications,
      telegramEnabled,
      duplicateSuppression: true,
    },
  };
}

function makeCandles(
  startTimeMs: number,
  prices: Array<{ o: number; h: number; l: number; c: number }>
): OhlcvCandle[] {
  return prices.map((p, idx) => {
    const openTime = startTimeMs + idx * 900_000;
    return {
      openTime,
      closeTime: openTime + 900_000,
      open: p.o,
      high: p.h,
      low: p.l,
      close: p.c,
      volume: 1200 + idx * 25,
      quoteVolume: (1200 + idx * 25) * p.c,
      isClosed: true,
    };
  });
}

function makeBaseSignal(direction: 'LONG' | 'SHORT', signalId: string, nowMs: number): PublishedResearchSignal {
  const iso = new Date(nowMs).toISOString();
  const isLong = direction === 'LONG';
  return {
    signalId,
    pipelineRunId: 'PIPE-VIS-TEST',
    verificationId: 'VER-VIS-13OF13',
    configVersion: 1,
    configHash: 'vis4test',
    canonicalAssetId: 'BTC',
    assetName: 'Bitcoin',
    profiles: ['MAJOR_COINS'],
    preferredExchange: 'okx',
    preferredSymbol: 'BTC-USDT-SWAP',
    timeframe: '15m',
    direction,
    state: 'PUBLISHED',
    publishedAt: iso,
    expiresAt: new Date(nowMs + 4 * 3600_000).toISOString(),
    cooldownUntil: new Date(nowMs + 3600_000).toISOString(),
    updatedAt: iso,
    referenceEntry: 50_000,
    entryZoneLow: 49_900,
    entryZoneHigh: 50_100,
    entryTrigger: `${direction} breakout retest trigger`,
    invalidationPrice: isLong ? 49_000 : 51_000,
    stopLossReference: isLong ? 49_000 : 51_000,
    stopDistancePct: 2.0,
    targets: [
      {
        level: 'T1',
        label: 'Target 1 (1.0R)',
        price: isLong ? 51_000 : 49_000,
        rrMultiple: 1.0,
        distancePct: 2.0,
        basis: 'STRUCTURAL_SWING',
        structuralRef: 'SW-1',
        verified: true,
      },
      {
        level: 'T2',
        label: 'Target 2 (2.0R)',
        price: isLong ? 52_000 : 48_000,
        rrMultiple: 2.0,
        distancePct: 4.0,
        basis: 'STRUCTURAL_SWING',
        structuralRef: 'SW-2',
        verified: true,
      },
      {
        level: 'T3',
        label: 'Target 3 (3.0R)',
        price: isLong ? 53_000 : 47_000,
        rrMultiple: 3.0,
        distancePct: 6.0,
        basis: 'STRUCTURAL_SWING',
        structuralRef: 'SW-3',
        verified: true,
      },
    ],
    primaryTargetPrice: isLong ? 53_000 : 47_000,
    riskRewardRatio: 3.0,
    spreadBps: 0.3,
    estimatedSlippageBps: 0.2,
    adverseFundingCostBps: 0.05,
    mtfStatus: 'ALIGNED',
    confluenceAligned: 5,
    retestObserved: true,
    rationale: ['15m breakout retest aligned with 1H/4H bullish market regime.'],
    invalidationConditions: ['Close beyond invalidation price invalidates research thesis.'],
    entryObservedAt: null,
    entryObservedPrice: null,
    targetsObserved: [],
    resolvedOutcome: null,
    stateHistory: [
      {
        fromState: null,
        toState: 'PUBLISHED',
        at: iso,
        reason: 'Published after verifier pass',
        observedPrice: 50_000,
        candleTime: nowMs,
      },
    ],
    disclaimer: 'Research signal only. signal_approved=false execution_enabled=false.',
    signal_approved: false,
    execution_enabled: false,
  };
}

async function withTempStores(fn: () => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cta-tg-visual-'));
  setSignalNotificationsDataDirForTests(dir);
  setSignalPublicationDataDirForTests(dir);
  setDigestDataDirForTests(dir);

  const prevTok = process.env.TELEGRAM_BOT_TOKEN;
  const prevChan = process.env.TELEGRAM_CHANNEL_ID;
  process.env.TELEGRAM_BOT_TOKEN = '123456:TEST_TOKEN_SECRET_XYZ';
  process.env.TELEGRAM_CHANNEL_ID = '-1001234567890';

  try {
    clearSignalNotificationsForTests();
    clearSignalPublicationStoreForTests();
    await fn();
  } finally {
    setSignalTelegramTransportForTests(null);
    setTelegramHttpSendersForTests(null);
    setSignalNotificationsDataDirForTests(null);
    setSignalPublicationDataDirForTests(null);
    setDigestDataDirForTests(null);

    if (prevTok === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = prevTok;

    if (prevChan === undefined) delete process.env.TELEGRAM_CHANNEL_ID;
    else process.env.TELEGRAM_CHANNEL_ID = prevChan;

    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('Phase 4 Visual Renderer: renders branded dark-theme 1200x720 PNG charts across all 10 signal & lifecycle event categories', () => {
  const t0 = Date.UTC(2026, 7, 10, 8, 0, 0);
  const candleStart = t0 - 30 * 900_000;
  const candles = makeCandles(
    candleStart,
    Array.from({ length: 32 }, (_, idx) => {
      const base = 49_400 + idx * 100 + Math.sin(idx * 0.4) * 180;
      return {
        o: base - 70,
        h: base + 190,
        l: base - 160,
        c: base + 80,
      };
    })
  );

  const cases: Array<{
    kind: TelegramVisualEventKind;
    direction: 'LONG' | 'SHORT';
    state: PublishedResearchSignal['state'];
    targetsObserved: Array<'T1' | 'T2' | 'T3'>;
    resolvedOutcome: PublishedResearchSignal['resolvedOutcome'];
    observedPrice: number;
    expectedBannerRe: RegExp;
    expectedRRe: RegExp;
  }> = [
    {
      kind: 'NEW_LONG_SIGNAL',
      direction: 'LONG',
      state: 'PUBLISHED',
      targetsObserved: [],
      resolvedOutcome: null,
      observedPrice: 50_000,
      expectedBannerRe: /NEW LONG SIGNAL/,
      expectedRRe: /Plan 1:3\.00|0\.00R|N\/A/,
    },
    {
      kind: 'NEW_SHORT_SIGNAL',
      direction: 'SHORT',
      state: 'PUBLISHED',
      targetsObserved: [],
      resolvedOutcome: null,
      observedPrice: 50_000,
      expectedBannerRe: /NEW SHORT SIGNAL/,
      expectedRRe: /Plan 1:3\.00|0\.00R|N\/A/,
    },
    {
      kind: 'ENTRY_TRIGGER_OBSERVED',
      direction: 'LONG',
      state: 'ACTIVE_MONITORING',
      targetsObserved: [],
      resolvedOutcome: null,
      observedPrice: 50_020,
      expectedBannerRe: /ENTRY TRIGGER OBSERVED/,
      expectedRRe: /\+0\.02R/,
    },
    {
      kind: 'TARGET_1_OBSERVED',
      direction: 'LONG',
      state: 'TARGET_1_OBSERVED',
      targetsObserved: ['T1'],
      resolvedOutcome: null,
      observedPrice: 51_000,
      expectedBannerRe: /TARGET 1 OBSERVED/,
      expectedRRe: /\+1\.00R/,
    },
    {
      kind: 'TARGET_2_OBSERVED',
      direction: 'LONG',
      state: 'TARGET_2_OBSERVED',
      targetsObserved: ['T1', 'T2'],
      resolvedOutcome: null,
      observedPrice: 52_000,
      expectedBannerRe: /TARGET 2 OBSERVED/,
      expectedRRe: /\+2\.00R/,
    },
    {
      kind: 'TARGET_3_OBSERVED',
      direction: 'LONG',
      state: 'TARGET_3_OBSERVED',
      targetsObserved: ['T1', 'T2', 'T3'],
      resolvedOutcome: 'TARGET_3',
      observedPrice: 53_000,
      expectedBannerRe: /TARGET 3 FULL HIT/,
      expectedRRe: /\+[23]\.00R/,
    },
    {
      kind: 'STOP_LOSS_OBSERVED',
      direction: 'LONG',
      state: 'STOP_LOSS_OBSERVED',
      targetsObserved: [],
      resolvedOutcome: 'STOP_LOSS',
      observedPrice: 49_000,
      expectedBannerRe: /STOP LOSS OBSERVED/,
      expectedRRe: /-1\.00R/,
    },
    {
      kind: 'SIGNAL_INVALIDATED',
      direction: 'LONG',
      state: 'INVALIDATED',
      targetsObserved: [],
      resolvedOutcome: 'INVALIDATED',
      observedPrice: 49_000,
      expectedBannerRe: /SIGNAL INVALIDATED/,
      expectedRRe: /-1\.00R|N\/A/,
    },
    {
      kind: 'SIGNAL_EXPIRED',
      direction: 'LONG',
      state: 'EXPIRED',
      targetsObserved: [],
      resolvedOutcome: 'EXPIRED',
      observedPrice: 50_450,
      expectedBannerRe: /SIGNAL EXPIRED/,
      expectedRRe: /0\.00R|N\/A/,
    },
    {
      kind: 'AMBIGUOUS_OUTCOME',
      direction: 'LONG',
      state: 'AMBIGUOUS',
      targetsObserved: [],
      resolvedOutcome: 'AMBIGUOUS',
      observedPrice: 50_500,
      expectedBannerRe: /AMBIGUOUS OUTCOME/,
      expectedRRe: /N\/A/,
    },
  ];

  for (const tc of cases) {
    const sig = makeBaseSignal(tc.direction, `SIG-VIS-${tc.kind}`, t0);
    sig.state = tc.state;
    sig.targetsObserved = tc.targetsObserved;
    sig.resolvedOutcome = tc.resolvedOutcome;
    if (tc.state !== 'PUBLISHED' && tc.state !== 'EXPIRED') {
      sig.entryObservedAt = new Date(candles[18].closeTime).toISOString();
      sig.entryObservedPrice = 50_000;
    }

    const rendered = renderSignalChartPng({
      signal: sig,
      candles,
      eventContext: {
        visualEventKind: tc.kind,
        observedPrice: tc.observedPrice,
        observedAt: new Date(candles[28].closeTime).toISOString(),
        candleTime: candles[28].openTime,
        toState: tc.state,
      },
    });

    assert.equal(rendered.width, 1200);
    assert.equal(rendered.height, 720);
    assert.equal(rendered.visualEventKind, tc.kind);
    assert.ok(rendered.pngBuffer.length > 6000);
    assert.equal(rendered.pngBuffer[0], 0x89);
    assert.equal(rendered.pngBuffer[1], 0x50);
    assert.equal(rendered.pngBuffer[2], 0x4e);
    assert.equal(rendered.pngBuffer[3], 0x47);

    // Mandatory institutional chart metadata & research guardrails
    assert.match(rendered.svg, /CTAQUANTTRADING/);
    assert.match(rendered.svg, /BTC\/USDT/);
    assert.match(rendered.svg, /OKX/);
    assert.match(rendered.svg, /BTC-USDT-SWAP/);
    assert.match(rendered.svg, new RegExp(sig.signalId));
    assert.match(rendered.svg, tc.expectedBannerRe);
    assert.match(rendered.svg, tc.expectedRRe);
    assert.match(rendered.svg, /RESEARCH ONLY \| NO GUARANTEED OUTCOMES/);
    assert.match(rendered.svg, /signal_approved=false.*execution_enabled=false/);
  }
});

test('Phase 4 Visual Renderer: refuses to fabricate charts when fewer than 2 valid closed candles exist', () => {
  const t0 = Date.UTC(2026, 7, 10, 10, 0, 0);
  const sig = makeBaseSignal('LONG', 'SIG-NO-CANDLES', t0);
  const singleCandle = makeCandles(t0, [{ o: 50_000, h: 50_200, l: 49_900, c: 50_100 }]);

  assert.throws(
    () => renderSignalChartPng({ signal: sig, candles: [] }),
    /Insufficient verified candles.*minimum 2 valid bars/i
  );
  assert.throws(
    () => renderSignalChartPng({ signal: sig, candles: singleCandle }),
    /Insufficient verified candles.*minimum 2 valid bars/i
  );
});

test('Phase 4 Telegram Transport Fallback: falls back cleanly to sendMessage text when sendPhoto fails AND recovers on retry', async () => {
  await withTempStores(async () => {
    const t0 = Date.UTC(2026, 7, 11, 12, 0, 0);
    const sig = makeBaseSignal('LONG', 'SIG-PHOTO-FALLBACK', t0);
    const candles = makeCandles(
      t0 - 10 * 900_000,
      Array.from({ length: 12 }, (_, idx) => ({
        o: 49_900 + idx * 10,
        h: 50_080 + idx * 10,
        l: 49_860 + idx * 10,
        c: 50_010 + idx * 10,
      }))
    );

    let sendPhotoCalls = 0;
    let sendTextCalls = 0;
    let photoShouldFail = true;
    let textShouldFail = false;

    setTelegramHttpSendersForTests({
      sendPhoto: async () => {
        sendPhotoCalls += 1;
        if (photoShouldFail) {
          return {
            ok: false,
            error: 'HTTP 413 at https://api.telegram.org/bot123456:TEST_TOKEN_SECRET_XYZ/sendPhoto',
          };
        }
        return { ok: true, error: null };
      },
      sendText: async () => {
        sendTextCalls += 1;
        if (textShouldFail) {
          return {
            ok: false,
            error: 'HTTP 502 at https://api.telegram.org/bot123456:TEST_TOKEN_SECRET_XYZ/sendMessage',
          };
        }
        return { ok: true, error: null };
      },
    });

    const cfg = makeConfig(true);
    const [rec1] = await dispatchPublishedSignalAlerts([sig], {
      config: cfg,
      nowMs: t0,
      candlesBySignalId: { [sig.signalId]: candles },
    });

    assert.equal(sendPhotoCalls, 1);
    assert.equal(sendTextCalls, 1);
    assert.equal(rec1.deliveryStatus, 'DELIVERED');
    assert.equal(rec1.hasChartPhoto, true);
    assert.equal(rec1.photoFallbackUsed, true);
    assert.equal(rec1.visualEventKind, 'NEW_LONG_SIGNAL');
    assert.match(rec1.message, /RESEARCH SIGNAL/);
    assert.match(rec1.message, /BTC\/USDT · LONG · 15M/);

    // Now test duplicate broadcast prevention for identical signal+event
    const [dup] = await dispatchPublishedSignalAlerts([sig], {
      config: cfg,
      nowMs: t0 + 10_000,
      candlesBySignalId: { [sig.signalId]: candles },
    });
    assert.equal(dup.deliveryStatus, 'SUPPRESSED_DUPLICATE');
    assert.equal(sendPhotoCalls, 1);
    assert.equal(sendTextCalls, 1);

    // Now simulate BOTH sendPhoto and sendText failing on Target 1 lifecycle event -> FAILED with redacted secret -> safe retry
    textShouldFail = true;
    sig.state = 'TARGET_1_OBSERVED';
    sig.entryObservedAt = new Date(t0 + 900_000).toISOString();
    sig.entryObservedPrice = 50_000;
    sig.targetsObserved = ['T1'];
    const t1Event: LifecycleTransitionEvent = {
      signalId: sig.signalId,
      canonicalAssetId: sig.canonicalAssetId,
      preferredExchange: sig.preferredExchange,
      preferredSymbol: sig.preferredSymbol,
      timeframe: sig.timeframe,
      direction: sig.direction,
      eventType: 'TARGET_OBSERVED',
      fromState: 'ACTIVE_MONITORING',
      toState: 'TARGET_1_OBSERVED',
      at: new Date(t0 + 1800_000).toISOString(),
      observedPrice: 51_000,
      candleTime: t0 + 1800_000,
      reason: 'Closed candle high reached T1 (51,000)',
    };

    const [failedT1] = await dispatchLifecycleTransitionAlerts([t1Event], {
      config: cfg,
      nowMs: t0 + 1800_000,
      signalsById: { [sig.signalId]: sig },
      candlesBySignalId: { [sig.signalId]: candles },
    });
    assert.equal(failedT1.deliveryStatus, 'FAILED');
    assert.equal(failedT1.visualEventKind, 'TARGET_1_OBSERVED');
    assert.equal(failedT1.photoFallbackUsed, true);
    assert.ok(failedT1.lastError);
    assert.doesNotMatch(failedT1.lastError, /TEST_TOKEN_SECRET_XYZ/);

    // Transport recovers -> retry delivers successfully
    photoShouldFail = false;
    textShouldFail = false;
    const retried = await retrySignalNotification(failedT1.notificationId, t0 + 1860_000);
    assert.ok(retried);
    assert.equal(retried.deliveryStatus, 'DELIVERED');
    assert.equal(retried.attempts, 2);
    assert.equal(retried.lastError, null);
  });
});

test('Phase 4 Visual Fallback & Lifecycle Integration: falls back to text on missing candles, emits Entry->T1->T2->T3, SL, and Daily/Weekly Digests cleanly', async () => {
  await withTempStores(async () => {
    const t0 = Date.UTC(2026, 7, 12, 9, 0, 0);
    const sig = makeBaseSignal('LONG', 'SIG-LIFE-VISUAL', t0);

    // 1. Insufficient candles fallback (< 2 bars) still delivers rich text notification safely
    const sentPayloads: Array<{ message: string; hasPhoto: boolean }> = [];
    setSignalTelegramTransportForTests(async (message, opts) => {
      sentPayloads.push({ message, hasPhoto: Boolean(opts?.photoPng && opts.photoPng.length > 0) });
      return { ok: true, error: null };
    });

    const cfg = makeConfig(true);
    const [textFallbackRec] = await dispatchPublishedSignalAlerts([sig], {
      config: cfg,
      nowMs: t0,
      candlesBySignalId: { [sig.signalId]: makeCandles(t0 - 900_000, [{ o: 50_000, h: 50_050, l: 49_950, c: 50_010 }]) },
    });
    assert.equal(textFallbackRec.deliveryStatus, 'DELIVERED');
    assert.equal(textFallbackRec.hasChartPhoto, false);
    assert.equal(textFallbackRec.photoFallbackUsed, true);
    assert.equal(sentPayloads[0].hasPhoto, false);

    // 2. Full real-candle progression Entry -> T1 -> T2 -> T3 dispatches distinct visual charts
    const progressionCandles = makeCandles(t0, [
      { o: 50_200, h: 50_250, l: 49_950, c: 50_020 }, // bar 0: Entry trigger observed
      { o: 50_020, h: 51_120, l: 50_000, c: 51_050 }, // bar 1: T1 observed (low stays above SL)
      { o: 51_050, h: 52_150, l: 50_900, c: 52_080 }, // bar 2: T2 observed
      { o: 52_080, h: 53_200, l: 52_000, c: 53_100 }, // bar 3: T3 observed
    ]);

    const evalOut = evaluateSignalLifecycleFromCandles(sig, progressionCandles, t0 + 4 * 900_000);
    assert.equal(evalOut.newState, 'TARGET_3_OBSERVED');
    assert.equal(evalOut.events.length, 4);

    const updatedSig: PublishedResearchSignal = {
      ...sig,
      state: evalOut.newState,
      entryObservedAt: evalOut.entryObservedAt,
      entryObservedPrice: evalOut.entryObservedPrice,
      targetsObserved: evalOut.targetsObserved,
      resolvedOutcome: evalOut.resolvedOutcome,
      stateHistory: [...sig.stateHistory, ...evalOut.transitions],
    };

    const lifecycleCaption = formatLifecycleSignalPost(updatedSig, evalOut.events[3]);
    assert.ok(lifecycleCaption.length <= 1020);
    assert.match(lifecycleCaption, /TARGET 3 FULL HIT/);
    assert.match(lifecycleCaption, /\+2\.00R \(Peak 3\.00R\)/);

    const dispatchedEvents = await dispatchLifecycleTransitionAlerts(evalOut.events, {
      config: cfg,
      nowMs: t0 + 4 * 900_000,
      signalsById: { [sig.signalId]: updatedSig },
      candlesBySignalId: { [sig.signalId]: progressionCandles },
    });
    assert.equal(dispatchedEvents.length, 4);
    assert.deepEqual(
      dispatchedEvents.map((r) => r.visualEventKind),
      [
        'ENTRY_TRIGGER_OBSERVED',
        'TARGET_1_OBSERVED',
        'TARGET_2_OBSERVED',
        'TARGET_3_OBSERVED',
      ]
    );
    assert.ok(dispatchedEvents.every((r) => r.deliveryStatus === 'DELIVERED' && r.hasChartPhoto));

    // 3. Daily and Weekly digest visual events deliver PNG cards cleanly
    const dailyDigest = await dispatchPerformanceDigest({
      period: 'DAILY',
      deliverTelegram: true,
      config: cfg,
      nowMs: t0 + 5 * 900_000,
    });
    assert.equal(dailyDigest.record.deliveryStatus, 'DELIVERED');
    assert.equal(dailyDigest.record.visualEventKind, 'DAILY_PERFORMANCE_DIGEST');
    assert.equal(dailyDigest.record.hasChartPhoto, true);

    const weeklyDigest = await dispatchPerformanceDigest({
      period: 'WEEKLY',
      deliverTelegram: true,
      config: cfg,
      nowMs: t0 + 6 * 900_000,
    });
    assert.equal(weeklyDigest.record.deliveryStatus, 'DELIVERED');
    assert.equal(weeklyDigest.record.visualEventKind, 'WEEKLY_PERFORMANCE_DIGEST');
    assert.equal(weeklyDigest.record.hasChartPhoto, true);

    const stored = listSignalNotifications({ limit: 20 });
    assert.ok(stored.notifications.length >= 7);
    assert.ok(stored.notifications.every((n) => n.signal_approved === false && n.execution_enabled === false));
  });
});

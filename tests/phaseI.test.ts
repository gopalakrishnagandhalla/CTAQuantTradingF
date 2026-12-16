import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { classifyTelegramTargetId } from '../server/engines/alerts.ts';
import { renderSignalChartPng } from '../server/engines/signalChartRenderer.ts';
import {
  clearSignalNotificationsForTests,
  dispatchAutomatedSignalNotification,
  dispatchLifecycleTransitionAlerts,
  dispatchPublishedSignalAlerts,
  dispatchSystemFailureAlert,
  formatAutomatedSignalMessage,
  formatProfessionalSignalPost,
  listSignalNotifications,
  retrySignalNotification,
  sendTestSignalNotification,
  setSignalNotificationsDataDirForTests,
  setSignalTelegramTransportForTests,
} from '../server/engines/signalNotifier.ts';
import {
  ALL_SIGNAL_ALERT_EVENTS,
  DEFAULT_AUTO_SIGNAL_CONFIG,
} from '../server/storage/signalConfigStore.ts';
import type {
  AutoSignalConfig,
  LifecycleTransitionEvent,
  OhlcvCandle,
  PublishedResearchSignal,
  SignalAlertEventType,
} from '../src/types/market.ts';

// SYNTHETIC TEST FIXTURES — strictly for deterministic Phase I 9-event notification testing.

function makeConfig(overrides?: Partial<AutoSignalConfig['notifications']>): AutoSignalConfig {
  return {
    ...DEFAULT_AUTO_SIGNAL_CONFIG,
    notifications: {
      ...DEFAULT_AUTO_SIGNAL_CONFIG.notifications,
      alertEvents: { ...DEFAULT_AUTO_SIGNAL_CONFIG.notifications.alertEvents },
      ...overrides,
    },
  };
}

function makeSyntheticSignal(
  direction: 'LONG' | 'SHORT',
  signalId: string,
  nowMs: number
): PublishedResearchSignal {
  const iso = new Date(nowMs).toISOString();
  const isLong = direction === 'LONG';
  return {
    signalId,
    pipelineRunId: 'PIPE-SYNTH-I',
    verificationId: 'VER-SYNTH-I',
    configVersion: 1,
    configHash: 'synthhashphasei',
    canonicalAssetId: isLong ? 'SOL' : 'ETH',
    assetName: isLong ? 'Solana' : 'Ethereum',
    profiles: ['MAJOR_COINS'],
    preferredExchange: 'okx',
    preferredSymbol: isLong ? 'SOL-USDT-SWAP' : 'ETH-USDT-SWAP',
    timeframe: '15m',
    direction,
    state: 'PUBLISHED',
    publishedAt: iso,
    expiresAt: new Date(nowMs + 4 * 3600_000).toISOString(),
    cooldownUntil: new Date(nowMs + 3600_000).toISOString(),
    updatedAt: iso,
    referenceEntry: isLong ? 100 : 200,
    entryZoneLow: isLong ? 99.5 : 199.5,
    entryZoneHigh: isLong ? 100.5 : 200.5,
    entryTrigger: 'Synthetic entry zone',
    invalidationPrice: isLong ? 97.5 : 204,
    stopLossReference: isLong ? 97 : 205,
    stopDistancePct: 3.0,
    targets: [
      {
        level: 'T1',
        label: 'Target 1 (1.0R)',
        price: isLong ? 103 : 195,
        rrMultiple: 1.0,
        distancePct: 3.0,
        basis: 'RISK_MULTIPLE_PROJECTION',
        structuralRef: null,
        verified: true,
      },
      {
        level: 'T2',
        label: 'Target 2 (2.0R)',
        price: isLong ? 106 : 190,
        rrMultiple: 2.0,
        distancePct: 6.0,
        basis: 'RISK_MULTIPLE_PROJECTION',
        structuralRef: null,
        verified: true,
      },
      {
        level: 'T3',
        label: 'Target 3 (3.0R)',
        price: isLong ? 109 : 185,
        rrMultiple: 3.0,
        distancePct: 9.0,
        basis: 'RISK_MULTIPLE_PROJECTION',
        structuralRef: null,
        verified: true,
      },
    ],
    primaryTargetPrice: isLong ? 109 : 185,
    riskRewardRatio: 3.0,
    spreadBps: 1.4,
    estimatedSlippageBps: 2.1,
    adverseFundingCostBps: 0.4,
    mtfStatus: 'ALIGNED',
    confluenceAligned: 4,
    retestObserved: true,
    rationale: ['Synthetic Phase I fixture'],
    invalidationConditions: ['Synthetic invalidation'],
    stateHistory: [
      {
        fromState: null,
        toState: 'PUBLISHED',
        at: iso,
        reason: 'Synthetic publish',
        observedPrice: isLong ? 100 : 200,
      },
    ],
    disclaimer: 'SYNTHETIC TEST FIXTURE ONLY',
    signal_approved: false,
    execution_enabled: false,
  };
}

async function withTempNotifierStore(fn: () => Promise<void>): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctaquant-phaseI-'));
  setSignalNotificationsDataDirForTests(tmpDir);
  setSignalTelegramTransportForTests(null);
  try {
    clearSignalNotificationsForTests();
    await fn();
  } finally {
    setSignalTelegramTransportForTests(null);
    setSignalNotificationsDataDirForTests(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

test('Phase I Signal Notifier: enforces research-only copy, filters promotional claims, and dispatches all 9 event types', async () => {
  await withTempNotifierStore(async () => {
    const formatted = formatAutomatedSignalMessage({
      eventType: 'NEW_LONG_SIGNAL',
      headline: 'Guaranteed profit risk-free 100% win buy now on BTC',
      details: ['Leaked url https://api.telegram.org/bot999999:SUPERSECRETTOKEN12345/sendMessage'],
    });
    assert.match(formatted, /RESEARCH ONLY \| NO GUARANTEED OUTCOMES/);
    assert.match(formatted, /signal_approved=false \| execution_enabled=false/);
    assert.doesNotMatch(formatted, /guaranteed profit|risk-free|100% win|buy now/i);
    assert.doesNotMatch(formatted, /SUPERSECRETTOKEN12345/);

    const sentMessages: string[] = [];
    setSignalTelegramTransportForTests(async (msg) => {
      sentMessages.push(msg);
      return { ok: true, error: null };
    });

    const t0 = Date.UTC(2026, 5, 20, 10, 0, 0);
    const cfg = makeConfig({ telegramEnabled: true, duplicateSuppression: true });

    // 1 & 2: NEW_LONG_SIGNAL & NEW_SHORT_SIGNAL
    const longSig = makeSyntheticSignal('LONG', 'SIG-PHASEI-LONG1', t0);
    const shortSig = makeSyntheticSignal('SHORT', 'SIG-PHASEI-SHORT1', t0);
    const pubRecs = await dispatchPublishedSignalAlerts([longSig, shortSig], { config: cfg, nowMs: t0 });
    assert.equal(pubRecs.length, 2);
    assert.equal(pubRecs[0].eventType, 'NEW_LONG_SIGNAL');
    assert.equal(pubRecs[1].eventType, 'NEW_SHORT_SIGNAL');
    assert.equal(pubRecs[0].deliveryStatus, 'DELIVERED');

    // 3..7: All 5 lifecycle transition events
    const iso = new Date(t0 + 60_000).toISOString();
    const lifecycleEvents: LifecycleTransitionEvent[] = [
      {
        signalId: longSig.signalId,
        canonicalAssetId: 'SOL',
        preferredExchange: 'okx',
        preferredSymbol: 'SOL-USDT-SWAP',
        timeframe: '15m',
        direction: 'LONG',
        eventType: 'ENTRY_TRIGGER_OBSERVED',
        fromState: 'PUBLISHED',
        toState: 'ACTIVE_MONITORING',
        at: iso,
        observedPrice: 100,
        candleTime: t0,
        reason: 'Entry zone reached',
      },
      {
        signalId: longSig.signalId,
        canonicalAssetId: 'SOL',
        preferredExchange: 'okx',
        preferredSymbol: 'SOL-USDT-SWAP',
        timeframe: '15m',
        direction: 'LONG',
        eventType: 'TARGET_OBSERVED',
        fromState: 'ACTIVE_MONITORING',
        toState: 'TARGET_1_OBSERVED',
        at: iso,
        observedPrice: 103,
        candleTime: t0 + 900_000,
        reason: 'Target 1 reached',
      },
      {
        signalId: longSig.signalId,
        canonicalAssetId: 'SOL',
        preferredExchange: 'okx',
        preferredSymbol: 'SOL-USDT-SWAP',
        timeframe: '15m',
        direction: 'LONG',
        eventType: 'STOP_LOSS_OBSERVED',
        fromState: 'TARGET_1_OBSERVED',
        toState: 'STOP_LOSS_OBSERVED',
        at: iso,
        observedPrice: 97,
        candleTime: t0 + 1800_000,
        reason: 'Stop-loss observed',
      },
      {
        signalId: shortSig.signalId,
        canonicalAssetId: 'ETH',
        preferredExchange: 'okx',
        preferredSymbol: 'ETH-USDT-SWAP',
        timeframe: '15m',
        direction: 'SHORT',
        eventType: 'SIGNAL_INVALIDATED',
        fromState: 'PUBLISHED',
        toState: 'INVALIDATED',
        at: iso,
        observedPrice: 205.5,
        candleTime: t0 + 900_000,
        reason: 'Pre-entry invalidation',
      },
      {
        signalId: 'SIG-PHASEI-EXP01',
        canonicalAssetId: 'BTC',
        preferredExchange: 'binance',
        preferredSymbol: 'BTCUSDT',
        timeframe: '15m',
        direction: 'LONG',
        eventType: 'SIGNAL_EXPIRED',
        fromState: 'PENDING_ENTRY',
        toState: 'EXPIRED',
        at: iso,
        observedPrice: null,
        candleTime: null,
        reason: 'Entry window elapsed',
      },
    ];
    const lifeRecs = await dispatchLifecycleTransitionAlerts(lifecycleEvents, {
      config: cfg,
      nowMs: t0 + 60_000,
    });
    assert.equal(lifeRecs.length, 5);
    assert.ok(lifeRecs.every((r) => r.deliveryStatus === 'DELIVERED'));

    // 8, 9 & 10: SCANNER_FAILURE, DATA_QUALITY_FAILURE & PERFORMANCE_DIGEST
    const scanFail = await dispatchSystemFailureAlert({
      eventType: 'SCANNER_FAILURE',
      scopeKey: 'BOTH:15m',
      headline: 'Synthetic scanner failure',
      details: ['All upstream venues unavailable'],
      config: cfg,
      nowMs: t0 + 120_000,
    });
    const dqFail = await dispatchSystemFailureAlert({
      eventType: 'DATA_QUALITY_FAILURE',
      scopeKey: 'BOTH:15m',
      headline: 'Synthetic data quality block',
      details: ['Stale closed candles detected'],
      config: cfg,
      nowMs: t0 + 120_000,
    });
    const digestNote = await dispatchAutomatedSignalNotification({
      eventType: 'PERFORMANCE_DIGEST',
      dedupeKey: 'DIGEST:DAILY:2026-06-20',
      signalId: null,
      canonicalAssetId: 'DAILY',
      exchange: 'okx',
      exchangeSymbol: 'DIGEST-DAILY',
      timeframe: '1d',
      direction: null,
      headline: 'Synthetic daily performance digest',
      details: ['Hit Rate: 75.0% | Net R: +2.00R'],
      config: cfg,
      nowMs: t0 + 120_000,
    });
    assert.equal(scanFail.deliveryStatus, 'DELIVERED');
    assert.equal(dqFail.deliveryStatus, 'DELIVERED');
    assert.equal(digestNote.deliveryStatus, 'DELIVERED');

    assert.equal(sentMessages.length, 10);

    const listed = listSignalNotifications({ limit: 50 });
    assert.equal(listed.summary.total, 10);
    assert.equal(listed.summary.delivered, 10);
    for (const ev of ALL_SIGNAL_ALERT_EVENTS) {
      assert.equal(listed.summary.byEventType[ev as SignalAlertEventType], 1, `Expected 1 record for ${ev}`);
    }
    assert.equal(listed.signal_approved, false);
    assert.equal(listed.execution_enabled, false);
  });
});

test('Phase I Signal Notifier: respects per-event toggles, duplicate suppression, and Telegram-off internal logging', async () => {
  await withTempNotifierStore(async () => {
    let calls = 0;
    setSignalTelegramTransportForTests(async () => {
      calls += 1;
      return { ok: true, error: null };
    });

    const t0 = Date.UTC(2026, 5, 20, 12, 0, 0);
    const sig = makeSyntheticSignal('LONG', 'SIG-PHASEI-DEDUP1', t0);

    // 1. Disabled event -> SKIPPED_EVENT_DISABLED, 0 network calls
    const disabledCfg = makeConfig({
      telegramEnabled: true,
      alertEvents: {
        ...DEFAULT_AUTO_SIGNAL_CONFIG.notifications.alertEvents,
        NEW_LONG_SIGNAL: false,
      },
    });
    const skipped = await dispatchPublishedSignalAlerts([sig], { config: disabledCfg, nowMs: t0 });
    assert.equal(skipped[0].deliveryStatus, 'SKIPPED_EVENT_DISABLED');
    assert.equal(calls, 0);

    // 2. Telegram disabled in config -> LOGGED_TELEGRAM_OFF, 0 network calls
    const logOnlyCfg = makeConfig({ telegramEnabled: false, duplicateSuppression: true });
    const logged = await dispatchPublishedSignalAlerts([sig], { config: logOnlyCfg, nowMs: t0 + 1000 });
    assert.equal(logged[0].deliveryStatus, 'LOGGED_TELEGRAM_OFF');
    assert.equal(logged[0].deliveryChannel, 'INTERNAL_LOG');
    assert.equal(calls, 0);

    // 3. Duplicate dispatch of the exact same signal inside dedupe window -> SUPPRESSED_DUPLICATE
    const enabledCfg = makeConfig({ telegramEnabled: true, duplicateSuppression: true });
    const dup = await dispatchPublishedSignalAlerts([sig], { config: enabledCfg, nowMs: t0 + 5000 });
    assert.equal(dup[0].deliveryStatus, 'SUPPRESSED_DUPLICATE');
    assert.equal(calls, 0);

    // 4. Distinct system failure followed by duplicate within 15m window -> first DELIVERED, second SUPPRESSED_DUPLICATE
    const f1 = await dispatchSystemFailureAlert({
      eventType: 'SCANNER_FAILURE',
      scopeKey: 'MAJOR_COINS:15m',
      headline: 'Worker failure #1',
      details: ['Network timeout'],
      config: enabledCfg,
      nowMs: t0 + 10_000,
    });
    const f2 = await dispatchSystemFailureAlert({
      eventType: 'SCANNER_FAILURE',
      scopeKey: 'MAJOR_COINS:15m',
      headline: 'Worker failure #2',
      details: ['Network timeout'],
      config: enabledCfg,
      nowMs: t0 + 60_000,
    });
    assert.equal(f1.deliveryStatus, 'DELIVERED');
    assert.equal(f2.deliveryStatus, 'SUPPRESSED_DUPLICATE');
    assert.equal(calls, 1);
  });
});

test('Phase I Signal Notifier: redacts leaked tokens in errors and recovers FAILED deliveries on retry', async () => {
  await withTempNotifierStore(async () => {
    let shouldFail = true;
    setSignalTelegramTransportForTests(async () => {
      if (shouldFail) {
        return {
          ok: false,
          error: 'Upstream error at https://api.telegram.org/bot11223344:TOPSECRETBOTKEY987654/sendMessage',
        };
      }
      return { ok: true, error: null };
    });

    const t0 = Date.UTC(2026, 5, 20, 14, 0, 0);
    const cfg = makeConfig({ telegramEnabled: true });
    const sig = makeSyntheticSignal('SHORT', 'SIG-PHASEI-RETRY1', t0);

    const [failed] = await dispatchPublishedSignalAlerts([sig], { config: cfg, nowMs: t0 });
    assert.equal(failed.deliveryStatus, 'FAILED');
    assert.equal(failed.attempts, 1);
    assert.ok(failed.lastError);
    assert.doesNotMatch(failed.lastError, /TOPSECRETBOTKEY987654/);

    // Now transport recovers -> retry transitions record to DELIVERED with attempts = 2
    shouldFail = false;
    const retried = await retrySignalNotification(failed.notificationId, t0 + 30_000);
    assert.ok(retried);
    assert.equal(retried.deliveryStatus, 'DELIVERED');
    assert.equal(retried.attempts, 2);
    assert.equal(retried.lastError, null);

    // Verify persistence on reload
    const listed = listSignalNotifications({ signalId: sig.signalId });
    assert.equal(listed.notifications.length, 1);
    assert.equal(listed.notifications[0].deliveryStatus, 'DELIVERED');
    assert.equal(listed.notifications[0].attempts, 2);
  });
});

test('Phase I Signal Notifier: handles operator research test dispatch cleanly with and without credentials', async () => {
  await withTempNotifierStore(async () => {
    const t0 = Date.UTC(2026, 5, 20, 16, 0, 0);

    // 1. Internal log test
    const loggedTest = await sendTestSignalNotification({
      eventType: 'TARGET_OBSERVED',
      deliverTelegram: false,
      nowMs: t0,
    });
    assert.equal(loggedTest.isTest, true);
    assert.equal(loggedTest.deliveryStatus, 'LOGGED_TELEGRAM_OFF');
    assert.equal(loggedTest.researchOnly, true);
    assert.equal(loggedTest.signal_approved, false);
    assert.equal(loggedTest.execution_enabled, false);
    assert.match(loggedTest.message, /RESEARCH TEST/);

    // Retrying an INTERNAL_LOG notification throws cleanly
    await assert.rejects(
      () => retrySignalNotification(loggedTest.notificationId, t0 + 1000),
      /Only Telegram signal notifications can be retried/i
    );

    // 2. Telegram test without configured env credentials -> graceful DISABLED_NO_CREDENTIALS
    const origToken = process.env.TELEGRAM_BOT_TOKEN;
    const origChan = process.env.TELEGRAM_CHANNEL_ID;
    const origChat = process.env.TELEGRAM_CHAT_ID;
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_CHANNEL_ID;
    delete process.env.TELEGRAM_CHAT_ID;
    try {
      const noCredTest = await sendTestSignalNotification({
        eventType: 'NEW_LONG_SIGNAL',
        deliverTelegram: true,
        nowMs: t0 + 5000,
      });
      assert.equal(noCredTest.deliveryStatus, 'DISABLED_NO_CREDENTIALS');
      assert.equal(noCredTest.deliveryChannel, 'TELEGRAM');
      assert.equal(noCredTest.attempts, 0);
    } finally {
      if (origToken !== undefined) process.env.TELEGRAM_BOT_TOKEN = origToken;
      if (origChan !== undefined) process.env.TELEGRAM_CHANNEL_ID = origChan;
      if (origChat !== undefined) process.env.TELEGRAM_CHAT_ID = origChat;
    }
  });
});

test('Phase I Channel Format & Chart Photo: renders PNG candlestick chart with targets, classifies channel IDs, and attaches photo to Telegram post', async () => {
  assert.equal(classifyTelegramTargetId('-1001234567890'), 'CHANNEL');
  assert.equal(classifyTelegramTargetId('@CTAQuantSignals'), 'CHANNEL');
  assert.equal(classifyTelegramTargetId('-456789012'), 'GROUP');
  assert.equal(classifyTelegramTargetId('987654321'), 'DIRECT_BOT_CHAT');
  assert.equal(classifyTelegramTargetId(null), 'UNCONFIGURED');

  await withTempNotifierStore(async () => {
    const t0 = Date.UTC(2026, 6, 1, 12, 0, 0);
    const sig = makeSyntheticSignal('LONG', 'SIG-CHART-PNG1', t0);
    const caption = formatProfessionalSignalPost(sig);
    assert.ok(caption.length <= 1020, `Caption length ${caption.length} must fit Telegram sendPhoto 1024-char limit`);
    assert.match(caption, /SOL\/USDT/);
    assert.match(caption, /Entry Zone/);
    assert.match(caption, /Stop-Loss/);
    assert.match(caption, /T1 \(1\.0R\)/);
    assert.match(caption, /T2 \(2\.0R\)/);
    assert.match(caption, /T3 \(3\.0R\)/);
    assert.match(caption, /RESEARCH ONLY \| NO GUARANTEED OUTCOMES/);
    assert.match(caption, /signal_approved=false \| execution_enabled=false/);

    // Synthetic closed OHLCV bars around entry=100 for PNG chart rendering verification
    const candles: OhlcvCandle[] = Array.from({ length: 65 }, (_, i) => {
      const base = 95 + i * 0.08 + Math.sin(i * 0.35) * 0.9;
      return {
        openTime: t0 - (65 - i) * 900_000,
        closeTime: t0 - (64 - i) * 900_000,
        open: base - 0.3,
        high: base + 0.85,
        low: base - 0.75,
        close: base + 0.25,
        volume: 1000 + i * 15,
        quoteVolume: (1000 + i * 15) * base,
        isClosed: true,
      };
    });

    const chart = renderSignalChartPng({ signal: sig, candles });
    assert.equal(chart.width, 1200);
    assert.equal(chart.height, 720);
    assert.ok(chart.pngBuffer.length > 5000, 'Rendered PNG chart should be a real non-trivial image');
    // Verify PNG magic bytes: 89 50 4E 47 0D 0A 1A 0A
    assert.equal(chart.pngBuffer[0], 0x89);
    assert.equal(chart.pngBuffer[1], 0x50);
    assert.equal(chart.pngBuffer[2], 0x4e);
    assert.equal(chart.pngBuffer[3], 0x47);
    assert.match(chart.svg, /T1 103\.00/);
    assert.match(chart.svg, /T2 106\.00/);
    assert.match(chart.svg, /T3 109\.00/);
    assert.match(chart.svg, /SL 97\.00/);

    let receivedPhotoLen = 0;
    let receivedParseMode: string | undefined;
    setSignalTelegramTransportForTests(async (_msg, opts) => {
      receivedPhotoLen = opts?.photoPng?.length ?? 0;
      receivedParseMode = opts?.parseMode;
      return { ok: true, error: null };
    });

    const cfg = makeConfig({ telegramEnabled: true });
    const recs = await dispatchPublishedSignalAlerts([sig], {
      config: cfg,
      nowMs: t0,
      candlesBySignalId: { [sig.signalId]: candles },
    });
    assert.equal(recs.length, 1);
    assert.equal(recs[0].deliveryStatus, 'DELIVERED');
    assert.equal(recs[0].hasChartPhoto, true);
    assert.equal(receivedParseMode, 'HTML');
    assert.ok(receivedPhotoLen > 5000, 'Transport should receive rendered PNG chart buffer');
  });
});


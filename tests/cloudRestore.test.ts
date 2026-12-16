import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  clearSignalNotificationsForTests,
  dispatchAutomatedSignalNotification,
  getAllSignalNotificationsForCloudSnapshot,
  restoreSignalNotificationsFromCloudSnapshot,
  setSignalNotificationsDataDirForTests,
} from '../server/engines/signalNotifier.ts';
import {
  createPaperTradeRecord,
  listPaperTrades,
  restorePaperTradesFromCloudSnapshot,
  setResearchDataDirForTests,
} from '../server/storage/researchStore.ts';
import {
  DEFAULT_AUTO_SIGNAL_CONFIG,
  restoreAutoSignalConfigFromCloud,
  saveAutoSignalConfig,
  setSignalConfigDataDirForTests,
} from '../server/storage/signalConfigStore.ts';
import {
  clearSignalPublicationStoreForTests,
  getAllSignalsForCloudSnapshot,
  restoreSignalsFromCloudSnapshot,
  setSignalPublicationDataDirForTests,
} from '../server/storage/signalPublicationStore.ts';
import type {
  PaperTrade,
  PublishedResearchSignal,
  SignalNotificationRecord,
  StoredAutoSignalConfig,
} from '../src/types/market.ts';

function makeSyntheticSignal(overrides: Partial<PublishedResearchSignal> = {}): PublishedResearchSignal {
  const base: PublishedResearchSignal = {
    signalId: 'SIG-CLOUD-001',
    pipelineRunId: 'PIPE-CLOUD-1',
    verificationId: 'VER-CLOUD-1',
    configVersion: 1,
    configHash: 'cloudhash',
    canonicalAssetId: 'BTC',
    assetName: 'Bitcoin',
    profiles: ['MAJOR_COINS'],
    preferredExchange: 'okx',
    preferredSymbol: 'BTC-USDT-SWAP',
    timeframe: '15m',
    direction: 'LONG',
    state: 'PUBLISHED',
    publishedAt: '2026-07-01T10:00:00.000Z',
    expiresAt: '2026-07-01T14:00:00.000Z',
    cooldownUntil: '2026-07-01T11:00:00.000Z',
    updatedAt: '2026-07-01T10:00:00.000Z',
    referenceEntry: 60000,
    entryZoneLow: 59900,
    entryZoneHigh: 60100,
    entryTrigger: 'LONG entry zone',
    invalidationPrice: 59000,
    stopLossReference: 59000,
    stopDistancePct: 1.67,
    targets: [
      {
        level: 'T1',
        label: 'Target 1 (1.0R)',
        price: 61000,
        rrMultiple: 1,
        distancePct: 1.67,
        basis: 'RISK_MULTIPLE_PROJECTION',
        structuralRef: null,
        verified: true,
      },
      {
        level: 'T2',
        label: 'Target 2 (2.0R)',
        price: 62000,
        rrMultiple: 2,
        distancePct: 3.33,
        basis: 'RISK_MULTIPLE_PROJECTION',
        structuralRef: null,
        verified: true,
      },
      {
        level: 'T3',
        label: 'Target 3 (3.0R)',
        price: 63000,
        rrMultiple: 3,
        distancePct: 5.0,
        basis: 'RISK_MULTIPLE_PROJECTION',
        structuralRef: null,
        verified: true,
      },
    ],
    primaryTargetPrice: 63000,
    riskRewardRatio: 3,
    spreadBps: 0.4,
    estimatedSlippageBps: 0.3,
    adverseFundingCostBps: 0.1,
    mtfStatus: 'ALIGNED',
    confluenceAligned: 5,
    retestObserved: true,
    rationale: ['Cloud restore fixture'],
    invalidationConditions: ['Below SL'],
    stateHistory: [
      {
        fromState: null,
        toState: 'PUBLISHED',
        at: '2026-07-01T10:00:00.000Z',
        reason: 'Published',
        observedPrice: 60000,
      },
    ],
    disclaimer: 'Research only',
    signal_approved: false,
    execution_enabled: false,
  };
  return { ...base, ...overrides };
}

test('Cloud restore non-destructively merges signals, prevents downgrades, and hydrates dedupe ledger', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctaquant-cloud-restore-'));
  setSignalPublicationDataDirForTests(tmpDir);
  setSignalNotificationsDataDirForTests(tmpDir);
  setResearchDataDirForTests(tmpDir);
  setSignalConfigDataDirForTests(tmpDir);

  try {
    clearSignalPublicationStoreForTests();
    clearSignalNotificationsForTests();

    // 1. Signals: initial restore adds missing signals and forces safety flags false
    const sig1Published = makeSyntheticSignal({
      signalId: 'SIG-CLOUD-001',
      state: 'PUBLISHED',
      // Simulate forged truthy flags in payload to ensure server strips them
      signal_approved: true as unknown as false,
      execution_enabled: true as unknown as false,
    });
    const sig2Closed = makeSyntheticSignal({
      signalId: 'SIG-CLOUD-002',
      canonicalAssetId: 'ETH',
      preferredSymbol: 'ETH-USDT-SWAP',
      state: 'TARGET_2_OBSERVED',
      updatedAt: '2026-07-01T12:00:00.000Z',
      stateHistory: [
        { fromState: null, toState: 'PUBLISHED', at: '2026-07-01T10:00:00.000Z', reason: 'Pub' },
        { fromState: 'PUBLISHED', toState: 'ACTIVE_MONITORING', at: '2026-07-01T10:30:00.000Z', reason: 'Entry' },
        { fromState: 'ACTIVE_MONITORING', toState: 'TARGET_1_OBSERVED', at: '2026-07-01T11:00:00.000Z', reason: 'T1' },
        { fromState: 'TARGET_1_OBSERVED', toState: 'TARGET_2_OBSERVED', at: '2026-07-01T12:00:00.000Z', reason: 'T2' },
      ],
    });

    const firstRes = restoreSignalsFromCloudSnapshot([sig1Published, sig2Closed]);
    assert.equal(firstRes.restoredCount, 2);
    assert.equal(firstRes.upgradedCount, 0);
    assert.equal(firstRes.totalCount, 2);

    const storedAfterFirst = getAllSignalsForCloudSnapshot(50);
    assert.equal(storedAfterFirst.every((s) => s.signal_approved === false && s.execution_enabled === false), true);

    // Attempt downgrade of SIG-CLOUD-002 (fewer stateHistory entries) & upgrade of SIG-CLOUD-001 (more transitions)
    const sig2Stale = makeSyntheticSignal({
      signalId: 'SIG-CLOUD-002',
      state: 'PUBLISHED',
      updatedAt: '2026-07-01T10:01:00.000Z',
      stateHistory: [{ fromState: null, toState: 'PUBLISHED', at: '2026-07-01T10:00:00.000Z', reason: 'Pub' }],
    });
    const sig1Advanced = makeSyntheticSignal({
      signalId: 'SIG-CLOUD-001',
      state: 'TARGET_1_OBSERVED',
      updatedAt: '2026-07-01T11:00:00.000Z',
      stateHistory: [
        { fromState: null, toState: 'PUBLISHED', at: '2026-07-01T10:00:00.000Z', reason: 'Pub' },
        { fromState: 'PUBLISHED', toState: 'ACTIVE_MONITORING', at: '2026-07-01T10:15:00.000Z', reason: 'Entry' },
        { fromState: 'ACTIVE_MONITORING', toState: 'TARGET_1_OBSERVED', at: '2026-07-01T11:00:00.000Z', reason: 'T1' },
      ],
    });

    const secondRes = restoreSignalsFromCloudSnapshot([sig2Stale, sig1Advanced]);
    assert.equal(secondRes.restoredCount, 0);
    assert.equal(secondRes.upgradedCount, 1);

    const snapshotAfterSecond = getAllSignalsForCloudSnapshot(50);
    const s1 = snapshotAfterSecond.find((s) => s.signalId === 'SIG-CLOUD-001');
    const s2 = snapshotAfterSecond.find((s) => s.signalId === 'SIG-CLOUD-002');
    assert.equal(s1?.state, 'TARGET_1_OBSERVED');
    assert.equal(s2?.state, 'TARGET_2_OBSERVED');

    // 2. Notifications: restore populates dedupeLedger so recent delivered signal events aren't re-sent
    const nowMs = Date.now();
    const recentIso = new Date(nowMs - 5 * 60_000).toISOString();
    const cloudNotif: SignalNotificationRecord = {
      notificationId: 'NTF-CLOUD-100',
      eventType: 'NEW_LONG_SIGNAL',
      dedupeKey: 'SIG_PUB:SIG-CLOUD-001:NEW_LONG_SIGNAL',
      signalId: 'SIG-CLOUD-001',
      canonicalAssetId: 'BTC',
      exchange: 'okx',
      exchangeSymbol: 'BTC-USDT-SWAP',
      timeframe: '15m',
      direction: 'LONG',
      fromState: null,
      toState: 'PUBLISHED',
      message: 'Synthetic cloud notification',
      hasChartPhoto: false,
      targetKind: 'CHANNEL',
      deliveryChannel: 'TELEGRAM',
      deliveryStatus: 'DELIVERED',
      attempts: 1,
      createdAt: recentIso,
      lastAttemptAt: recentIso,
      lastError: null,
      isTest: false,
      researchOnly: true,
      signal_approved: false,
      execution_enabled: false,
    };

    const ntfRestore = restoreSignalNotificationsFromCloudSnapshot([cloudNotif]);
    assert.equal(ntfRestore.restoredCount, 1);
    assert.equal(getAllSignalNotificationsForCloudSnapshot(50).length, 1);

    // Re-dispatching the exact same dedupeKey must be suppressed by the restored dedupeLedger
    const deduped = await dispatchAutomatedSignalNotification({
      eventType: 'NEW_LONG_SIGNAL',
      dedupeKey: 'SIG_PUB:SIG-CLOUD-001:NEW_LONG_SIGNAL',
      signalId: 'SIG-CLOUD-001',
      headline: 'Duplicate check',
      details: ['Should suppress after restore'],
      config: DEFAULT_AUTO_SIGNAL_CONFIG,
      nowMs,
    });
    assert.equal(deduped.deliveryStatus, 'SUPPRESSED_DUPLICATE');

    // 3. Paper Trades: restore merges open/closed without downgrading closed local trades
    const localTrade = createPaperTradeRecord({
      canonicalAssetId: 'BTC',
      exchange: 'okx',
      exchangeSymbol: 'BTC-USDT-SWAP',
      timeframe: '15m',
      strategyTag: 'Local-Strategy',
      direction: 'LONG',
      entryPrice: 60000,
      stopLoss: 59000,
      targetPrice: 63000,
      positionSizeUsdt: 1000,
    });
    const cloudOnlyTrade: PaperTrade = {
      ...localTrade,
      id: 'PT-CLOUD-999',
      canonicalAssetId: 'SOL',
      exchangeSymbol: 'SOL-USDT-SWAP',
      entryPrice: 150,
      stopLoss: 145,
      targetPrice: 165,
      outcome: 'WIN',
      exitPrice: 165,
      exitReason: 'TARGET_REACHED',
      exitTimestamp: recentIso,
      netPnlUsdt: 95,
      realizedRMultiple: 2.85,
      storageType: 'CLOUD_FIRESTORE',
    };
    const tradeRestore = restorePaperTradesFromCloudSnapshot([cloudOnlyTrade]);
    assert.equal(tradeRestore.restoredCount, 1);
    assert.equal(listPaperTrades().length, 2);

    // 4. AutoSignalConfig: restores custom config onto fresh disk and ignores stale cloud config later
    const customCloudCfg: StoredAutoSignalConfig = {
      config: {
        ...DEFAULT_AUTO_SIGNAL_CONFIG,
        risk: { ...DEFAULT_AUTO_SIGNAL_CONFIG.risk, minRiskReward: 4 },
      },
      configVersion: 3,
      configHash: 'customhash3',
      updatedAt: recentIso,
      storageType: 'SERVER_PERSISTENT',
      executionEnabled: false,
      signalApprovedDefault: false,
    };
    const cfgRes1 = restoreAutoSignalConfigFromCloud(customCloudCfg);
    assert.equal(cfgRes1.restored, true);
    assert.equal(cfgRes1.stored.config.risk.minRiskReward, 4);

    // Advance local config and ensure older cloud version does not overwrite it
    const savedNewer = saveAutoSignalConfig({
      risk: { ...DEFAULT_AUTO_SIGNAL_CONFIG.risk, minRiskReward: 5 },
    });
    assert.equal(savedNewer.ok, true);
    const cfgRes2 = restoreAutoSignalConfigFromCloud(customCloudCfg);
    assert.equal(cfgRes2.restored, false);
    assert.equal(cfgRes2.stored.config.risk.minRiskReward, 5);
  } finally {
    setSignalPublicationDataDirForTests(null);
    setSignalNotificationsDataDirForTests(null);
    setResearchDataDirForTests(null);
    setSignalConfigDataDirForTests(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

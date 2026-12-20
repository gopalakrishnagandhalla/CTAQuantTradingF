import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import {
  clearSignalNotificationsForTests,
  dispatchAutomatedSignalNotification,
  setSignalNotificationsDataDirForTests,
} from '../server/engines/signalNotifier.ts';
import { MarketStreamManager, type MinimalWebSocket } from '../server/providers/streamManager.ts';
import { realtimeEventBus, type ServerRealtimeEvent } from '../server/realtime/eventBus.ts';
import { attachRealtimeWsHub, issueWsTicket } from '../server/realtime/wsHub.ts';
import {
  closePaperTradeRecord,
  createPaperTradeRecord,
  setResearchDataDirForTests,
} from '../server/storage/researchStore.ts';
import {
  DEFAULT_AUTO_SIGNAL_CONFIG,
  saveAutoSignalConfig,
  setSignalConfigDataDirForTests,
} from '../server/storage/signalConfigStore.ts';
import {
  applySignalLifecycleUpdate,
  clearSignalPublicationStoreForTests,
  restoreSignalsFromCloudSnapshot,
  setSignalPublicationDataDirForTests,
} from '../server/storage/signalPublicationStore.ts';
import type { PublishedResearchSignal } from '../src/types/market.ts';
import type { RealtimeServerMessage } from '../src/types/realtime.ts';

function makeFixtureSignal(overrides: Partial<PublishedResearchSignal> = {}): PublishedResearchSignal {
  return {
    signalId: 'SIG-RT-001',
    pipelineRunId: 'PIPE-RT-1',
    verificationId: 'VER-RT-1',
    configVersion: 1,
    configHash: 'rthash',
    canonicalAssetId: 'BTC',
    assetName: 'Bitcoin',
    profiles: ['MAJOR_COINS'],
    preferredExchange: 'okx',
    preferredSymbol: 'BTC-USDT-SWAP',
    timeframe: '15m',
    direction: 'LONG',
    state: 'ACTIVE_MONITORING',
    publishedAt: '2026-07-01T10:00:00.000Z',
    expiresAt: '2026-07-01T18:00:00.000Z',
    cooldownUntil: '2026-07-01T11:00:00.000Z',
    updatedAt: '2026-07-01T10:05:00.000Z',
    referenceEntry: 60000,
    entryZoneLow: 59900,
    entryZoneHigh: 60100,
    entryTrigger: 'LONG entry zone',
    entryObservedAt: '2026-07-01T10:05:00.000Z',
    entryObservedPrice: 60000,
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
    rationale: ['Realtime WS test fixture'],
    invalidationConditions: ['Below SL'],
    stateHistory: [
      {
        fromState: null,
        toState: 'PUBLISHED',
        at: '2026-07-01T10:00:00.000Z',
        reason: 'Published',
        observedPrice: 60000,
      },
      {
        fromState: 'PUBLISHED',
        toState: 'ACTIVE_MONITORING',
        at: '2026-07-01T10:05:00.000Z',
        reason: 'Entry triggered',
        observedPrice: 60000,
      },
    ],
    disclaimer: 'Research only',
    signal_approved: false,
    execution_enabled: false,
    ...overrides,
  };
}

function waitForWsMessage<T extends RealtimeServerMessage['type']>(
  queue: RealtimeServerMessage[],
  type: T,
  predicate?: (msg: Extract<RealtimeServerMessage, { type: T }>) => boolean,
  timeoutMs = 3000
): Promise<Extract<RealtimeServerMessage, { type: T }>> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = () => {
      for (const m of queue) {
        if (m.type === type) {
          const typed = m as Extract<RealtimeServerMessage, { type: T }>;
          if (!predicate || predicate(typed)) {
            resolve(typed);
            return;
          }
        }
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error(`Timed out waiting for WS message type=${type}`));
        return;
      }
      setTimeout(check, 15);
    };
    check();
  });
}

test('ServerRealtimeEventBus delivers events to multiple subscribers and isolates errors', () => {
  const received: ServerRealtimeEvent[] = [];
  const unsubBad = realtimeEventBus.subscribe(() => {
    throw new Error('Synthetic listener failure');
  });
  const unsubGood = realtimeEventBus.subscribe((ev) => {
    received.push(ev);
  });

  try {
    realtimeEventBus.emit({
      type: 'scorecard:dirty',
      data: { reason: 'unit-test', emittedAt: '2026-07-01T10:00:00.000Z' },
    });
    assert.equal(received.length, 1);
    assert.equal(received[0].type, 'scorecard:dirty');
  } finally {
    unsubBad();
    unsubGood();
  }
});

test('MarketStreamManager merges subscriptions via ensureAssetsSubscribed and emits tick:update & stream:status', () => {
  const listenersByExchange = new Map<string, Map<string, Array<(ev: unknown) => void>>>();
  const sentPayloads: string[] = [];

  const manager = new MarketStreamManager((url) => {
    const map = new Map<string, Array<(ev: unknown) => void>>();
    listenersByExchange.set(url, map);
    const sock: MinimalWebSocket = {
      readyState: 1,
      send: (d: string) => sentPayloads.push(d),
      close: () => {
        sock.readyState = 3;
      },
      addEventListener: (type, fn) => {
        const arr = map.get(type) ?? [];
        arr.push(fn);
        map.set(type, arr);
      },
    };
    return sock;
  });

  const busEvents: ServerRealtimeEvent[] = [];
  const unsub = realtimeEventBus.subscribe((ev) => {
    busEvents.push(ev);
  });

  try {
    manager.start({ exchanges: ['okx'], canonicalAssets: ['BTC'] });
    const okxUrl = 'wss://ws.okx.com/ws/v5/public';
    const okxListeners = listenersByExchange.get(okxUrl);
    assert.ok(okxListeners);

    // Open socket and send tick
    for (const fn of okxListeners.get('open') ?? []) fn({});
    for (const fn of okxListeners.get('message') ?? []) {
      fn({
        data: JSON.stringify({
          arg: { channel: 'tickers', instId: 'BTC-USDT-SWAP' },
          data: [{ instId: 'BTC-USDT-SWAP', last: '61500.5', bidPx: '61500.0', askPx: '61501.0', ts: '1720000000000' }],
        }),
      });
    }

    const tickEvent = busEvents.find((e) => e.type === 'tick:update');
    assert.ok(tickEvent);
    if (tickEvent.type === 'tick:update') {
      assert.equal(tickEvent.data.tick.canonicalAssetId, 'BTC');
      assert.equal(tickEvent.data.tick.lastPrice, 61500.5);
    }
    assert.ok(busEvents.some((e) => e.type === 'stream:status'));

    // Ensure already-subscribed BTC on OKX does NOT recreate socket
    const prevSocketCount = sentPayloads.length;
    manager.ensureAssetsSubscribed(['BTC'], ['okx']);
    assert.equal(sentPayloads.length, prevSocketCount);

    // Adding ETH should expand active symbols without dropping BTC
    const statusAfter = manager.ensureAssetsSubscribed(['ETH'], ['okx']);
    const okxHealth = statusAfter.exchanges.find((e) => e.exchange === 'okx');
    assert.ok(okxHealth?.subscribedSymbols.includes('BTC-USDT-SWAP'));
    assert.ok(okxHealth?.subscribedSymbols.includes('ETH-USDT-SWAP'));
  } finally {
    unsub();
    manager.stop();
  }
});

test('Real-time /ws hub broadcasts init, tick updates, signal lifecycle, scorecard recalculation, notifications, and paper trades', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctaquant-ws-test-'));
  setSignalConfigDataDirForTests(tmpDir);
  setSignalPublicationDataDirForTests(tmpDir);
  setSignalNotificationsDataDirForTests(tmpDir);
  setResearchDataDirForTests(tmpDir);

  const server = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end('ok');
  });

  const hub = attachRealtimeWsHub(server, {
    autoStartMarketStreams: false,
    path: '/ws',
  });

  let client: WebSocket | null = null;

  try {
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const port = addr.port;

    // Seed config & active signal
    saveAutoSignalConfig(DEFAULT_AUTO_SIGNAL_CONFIG);
    restoreSignalsFromCloudSnapshot([makeFixtureSignal()]);

    // 0. Unauthenticated /ws upgrade MUST be rejected
    await assert.rejects(
      () =>
        new Promise<void>((resolve, reject) => {
          const unauth = new WebSocket(`ws://127.0.0.1:${port}/ws`);
          unauth.once('open', () => {
            unauth.close();
            resolve();
          });
          unauth.once('error', reject);
        })
    );

    const { ticket } = issueWsTicket('uid-rt-test');
    const received: RealtimeServerMessage[] = [];
    client = new WebSocket(`ws://127.0.0.1:${port}/ws?ticket=${encodeURIComponent(ticket)}`);
    client.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf-8')) as RealtimeServerMessage;
      received.push(msg);
    });

    await new Promise<void>((resolve, reject) => {
      client!.once('open', () => resolve());
      client!.once('error', reject);
    });

    // 1. Initial hydration message with safety locks enforced
    const initMsg = await waitForWsMessage(received, 'init');
    assert.equal(initMsg.data.signal_approved, false);
    assert.equal(initMsg.data.execution_enabled, false);
    assert.equal(initMsg.data.signals.length, 1);
    assert.equal(initMsg.data.signals[0].signalId, 'SIG-RT-001');

    // 2. Heartbeat ping -> pong
    client.send(JSON.stringify({ type: 'ping' }));
    const pongMsg = await waitForWsMessage(received, 'pong');
    assert.ok(pongMsg.data.serverUtcTime);

    // 3. Real-time tick broadcast via bus
    realtimeEventBus.emit({
      type: 'tick:update',
      data: {
        tick: {
          exchange: 'okx',
          canonicalAssetId: 'BTC',
          exchangeSymbol: 'BTC-USDT-SWAP',
          lastPrice: 63100,
          bidPrice: 63099,
          askPrice: 63101,
          spreadBps: 0.32,
          exchangeTimestamp: Date.now(),
          receivedAt: new Date().toISOString(),
          transport: 'WEBSOCKET',
        },
        emittedAt: new Date().toISOString(),
      },
    });
    const tickMsg = await waitForWsMessage(received, 'tick:update', (m) => m.data.tick.lastPrice === 63100);
    assert.equal(tickMsg.data.tick.canonicalAssetId, 'BTC');

    // 4. Signal lifecycle transition -> broadcasts signal:lifecycle AND automatic scorecard:updated
    applySignalLifecycleUpdate({
      signalId: 'SIG-RT-001',
      newState: 'TARGET_3_OBSERVED',
      transitions: [
        {
          fromState: 'ACTIVE_MONITORING',
          toState: 'TARGET_3_OBSERVED',
          at: '2026-07-01T10:30:00.000Z',
          reason: 'Closed candle hit T3',
          observedPrice: 63100,
        },
      ],
      lastMonitoredAt: '2026-07-01T10:30:00.000Z',
      highestObservedPrice: 63100,
      targetsObserved: ['T1', 'T2', 'T3'],
      resolvedOutcome: 'TARGET_3',
    });

    const lifecycleMsg = await waitForWsMessage(
      received,
      'signal:lifecycle',
      (m) => m.data.signal.state === 'TARGET_3_OBSERVED'
    );
    assert.equal(lifecycleMsg.data.signal_approved, false);
    assert.equal(lifecycleMsg.data.execution_enabled, false);

    const scorecardMsg = await waitForWsMessage(
      received,
      'scorecard:updated',
      (m) => m.data.scorecard.counts.target3Hits === 1
    );
    assert.equal(scorecardMsg.data.scorecard.headline.hitRatePct, 100);
    assert.equal(scorecardMsg.data.signal_approved, false);
    assert.equal(scorecardMsg.data.execution_enabled, false);

    // 5. Notification dispatch -> broadcasts notification:created
    await dispatchAutomatedSignalNotification({
      config: DEFAULT_AUTO_SIGNAL_CONFIG,
      eventType: 'TARGET_OBSERVED',
      signalId: lifecycleMsg.data.signal.signalId,
      canonicalAssetId: lifecycleMsg.data.signal.canonicalAssetId,
      exchange: lifecycleMsg.data.signal.preferredExchange,
      exchangeSymbol: lifecycleMsg.data.signal.preferredSymbol,
      timeframe: lifecycleMsg.data.signal.timeframe,
      direction: lifecycleMsg.data.signal.direction,
      fromState: 'ACTIVE_MONITORING',
      toState: 'TARGET_3_OBSERVED',
      headline: 'SIG-RT-001 Target 3 Hit',
      details: ['Closed candle reached T3 at 63100'],
      dedupeKey: 'SIG-RT-001:T3:test',
    });
    const notifMsg = await waitForWsMessage(
      received,
      'notification:created',
      (m) => m.data.notification.eventType === 'TARGET_OBSERVED'
    );
    assert.equal(notifMsg.data.notification.signalId, 'SIG-RT-001');
    assert.equal(notifMsg.data.execution_enabled, false);

    // 6. Paper trade create + close -> broadcasts paper:updated
    const trade = createPaperTradeRecord({
      canonicalAssetId: 'ETH',
      exchange: 'bybit',
      exchangeSymbol: 'ETHUSDT',
      timeframe: '1h',
      strategyTag: 'RT-Test',
      direction: 'LONG',
      entryPrice: 3000,
      stopLoss: 2900,
      targetPrice: 3300,
      positionSizeUsdt: 1000,
    });
    const createdPaperMsg = await waitForWsMessage(
      received,
      'paper:updated',
      (m) => m.data.trade.id === trade.id && m.data.action === 'CREATED'
    );
    assert.equal(createdPaperMsg.data.execution_enabled, false);

    closePaperTradeRecord({
      id: trade.id,
      exitPrice: 3300,
      exitReason: 'TARGET_REACHED',
    });
    const closedPaperMsg = await waitForWsMessage(
      received,
      'paper:updated',
      (m) => m.data.trade.id === trade.id && m.data.action === 'CLOSED'
    );
    assert.equal(closedPaperMsg.data.trade.outcome, 'WIN');
  } finally {
    if (client && client.readyState === WebSocket.OPEN) {
      client.close();
    }
    hub.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    clearSignalPublicationStoreForTests();
    clearSignalNotificationsForTests();
    setSignalConfigDataDirForTests(null);
    setSignalPublicationDataDirForTests(null);
    setSignalNotificationsDataDirForTests(null);
    setResearchDataDirForTests(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

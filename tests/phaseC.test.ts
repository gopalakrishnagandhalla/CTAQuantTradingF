import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { rankBestExecutionVenue } from '../server/engines/venueSelector.ts';
import {
  EXCHANGE_WS_ENDPOINTS,
  MarketStreamManager,
  parseExchangeWsMessage,
  validateAllowedWsUrl,
  type MinimalWebSocket,
} from '../server/providers/streamManager.ts';
import {
  saveAutoSignalConfig,
  setSignalConfigDataDirForTests,
} from '../server/storage/signalConfigStore.ts';
import {
  BackgroundScanWorker,
  setWorkerDataDirForTests,
} from '../server/worker/scanWorker.ts';
import type {
  ExchangeId,
  FundingSnapshot,
  NormalizedContract,
  OrderBookSnapshot,
} from '../src/types/market.ts';

function makeSyntheticContract(exchange: ExchangeId, base: string, symbol: string): NormalizedContract {
  return {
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
    tickSize: 0.1,
    quantityStep: 0.001,
    minOrderQty: 0.001,
    maxOrderQty: 10000,
    minNotional: 5,
    verified: true,
    verificationIssues: [],
    source: 'synthetic-test-fixture',
    fetchedAt: new Date().toISOString(),
  };
}

function makeSyntheticBook(params: {
  exchange: ExchangeId;
  symbol: string;
  bid: number;
  ask: number;
  depthQty: number;
  ageMs: number;
  nowMs: number;
}): OrderBookSnapshot {
  const { exchange, symbol, bid, ask, depthQty, ageMs, nowMs } = params;
  return {
    exchange,
    exchangeSymbol: symbol,
    bids: [
      { price: bid, rawQuantity: depthQty, baseQuantity: depthQty, quoteNotional: Number((bid * depthQty).toFixed(2)) },
      { price: bid - 1, rawQuantity: depthQty, baseQuantity: depthQty, quoteNotional: Number(((bid - 1) * depthQty).toFixed(2)) },
    ],
    asks: [
      { price: ask, rawQuantity: depthQty, baseQuantity: depthQty, quoteNotional: Number((ask * depthQty).toFixed(2)) },
      { price: ask + 1, rawQuantity: depthQty, baseQuantity: depthQty, quoteNotional: Number(((ask + 1) * depthQty).toFixed(2)) },
    ],
    exchangeTimestamp: nowMs - ageMs,
    fetchedAt: new Date(nowMs).toISOString(),
    ageMs,
    quantityUnit: 'BASE',
    contractMultiplier: 1,
    quantityNormalized: true,
    source: 'synthetic-test-fixture',
  };
}

function makeSyntheticFunding(exchange: ExchangeId, symbol: string, rate: number | null, nowMs: number): FundingSnapshot {
  return {
    exchange,
    exchangeSymbol: symbol,
    fundingRate: rate,
    nextFundingTime: nowMs + 3_600_000,
    fundingIntervalHours: 8,
    exchangeTimestamp: nowMs - 500,
    fetchedAt: new Date(nowMs).toISOString(),
    source: 'synthetic-test-fixture',
  };
}

test('Phase C Best-Venue Selector: deterministically ranks 4 exchanges and fails closed when none pass', () => {
  const nowMs = Date.UTC(2026, 5, 10, 12, 0, 0);

  // Synthetic test fixtures comparing 4 exchanges for BTC LONG:
  // - OKX: tightest spread (1 bps), deep book, favorable funding -> should rank #1
  // - Bybit: good spread (3 bps), deeper book, slight positive funding -> should rank #2
  // - Binance: stale book (12s old > 5s limit) -> FAIL/BLOCKED
  // - Bitget: missing funding -> BLOCKED
  const result = rankBestExecutionVenue({
    canonicalAssetId: 'BTC',
    direction: 'LONG',
    nowMs,
    venues: [
      {
        exchange: 'binance',
        contract: makeSyntheticContract('binance', 'BTC', 'BTCUSDT'),
        orderBook: makeSyntheticBook({ exchange: 'binance', symbol: 'BTCUSDT', bid: 100000, ask: 100010, depthQty: 5, ageMs: 12_000, nowMs }),
        funding: makeSyntheticFunding('binance', 'BTCUSDT', 0.0001, nowMs),
      },
      {
        exchange: 'bybit',
        contract: makeSyntheticContract('bybit', 'BTC', 'BTCUSDT'),
        orderBook: makeSyntheticBook({ exchange: 'bybit', symbol: 'BTCUSDT', bid: 100000, ask: 100030, depthQty: 5, ageMs: 800, nowMs }),
        funding: makeSyntheticFunding('bybit', 'BTCUSDT', 0.0002, nowMs),
      },
      {
        exchange: 'bitget',
        contract: makeSyntheticContract('bitget', 'BTC', 'BTCUSDT'),
        orderBook: makeSyntheticBook({ exchange: 'bitget', symbol: 'BTCUSDT', bid: 100000, ask: 100015, depthQty: 5, ageMs: 900, nowMs }),
        funding: makeSyntheticFunding('bitget', 'BTCUSDT', null, nowMs),
      },
      {
        exchange: 'okx',
        contract: makeSyntheticContract('okx', 'BTC', 'BTC-USDT-SWAP'),
        orderBook: makeSyntheticBook({ exchange: 'okx', symbol: 'BTC-USDT-SWAP', bid: 100000, ask: 100010, depthQty: 5, ageMs: 700, nowMs }),
        funding: makeSyntheticFunding('okx', 'BTC-USDT-SWAP', -0.0001, nowMs),
      },
    ],
  });

  assert.equal(result.status, 'PASS');
  assert.equal(result.preferredExchange, 'okx');
  assert.equal(result.preferredSymbol, 'BTC-USDT-SWAP');
  assert.equal(result.eligibleVenueCount, 2);
  assert.equal(result.totalVenuesChecked, 4);
  assert.equal(result.venues[0].exchange, 'okx');
  assert.equal(result.venues[0].rank, 1);
  assert.equal(result.venues[1].exchange, 'bybit');
  assert.equal(result.venues[1].rank, 2);
  assert.equal(result.signal_approved, false);
  assert.equal(result.execution_enabled, false);

  // Fail-closed test: all venues unverified or missing order books
  const allBlocked = rankBestExecutionVenue({
    canonicalAssetId: 'BTC',
    direction: 'SHORT',
    nowMs,
    venues: [
      { exchange: 'binance', contract: null, orderBook: null, funding: null, providerError: 'HTTP 451 Geo-blocked' },
      { exchange: 'okx', contract: makeSyntheticContract('okx', 'BTC', 'BTC-USDT-SWAP'), orderBook: null, funding: null },
    ],
  });
  assert.equal(allBlocked.preferredExchange, null);
  assert.equal(allBlocked.status, 'BLOCKED');
  assert.equal(allBlocked.eligibleVenueCount, 0);
  assert.ok(allBlocked.blockingReasons.some((r) => r.includes('451')));
});

test('Phase C Streaming Layer: strict WebSocket allowlist, 4-exchange payload parsing, and REST fallback', () => {
  // Security allowlist checks
  for (const url of Object.values(EXCHANGE_WS_ENDPOINTS)) {
    assert.equal(validateAllowedWsUrl(url), url);
  }
  assert.throws(() => validateAllowedWsUrl('ws://fstream.binance.com/ws'), /non-TLS/);
  assert.throws(() => validateAllowedWsUrl('wss://127.0.0.1/ws'), /unauthorized/);
  assert.throws(() => validateAllowedWsUrl('wss://malicious.example.com/ws'), /unauthorized/);

  const nowMs = Date.UTC(2026, 5, 10, 12, 0, 0);

  // Official wire-format parsing (synthetic fixture payloads)
  const binanceTick = parseExchangeWsMessage(
    'binance',
    JSON.stringify({ e: 'bookTicker', s: 'BTCUSDT', b: '95000.0', a: '95009.5', T: nowMs - 100 }),
    nowMs
  );
  assert.ok(binanceTick);
  assert.equal(binanceTick.canonicalAssetId, 'BTC');
  assert.equal(binanceTick.spreadBps, 1);

  const bybitTick = parseExchangeWsMessage(
    'bybit',
    JSON.stringify({ topic: 'tickers.ETHUSDT', ts: nowMs - 50, data: { symbol: 'ETHUSDT', lastPrice: '3200.5', bid1Price: '3200.0', ask1Price: '3201.0' } }),
    nowMs
  );
  assert.ok(bybitTick);
  assert.equal(bybitTick.canonicalAssetId, 'ETH');
  assert.equal(bybitTick.lastPrice, 3200.5);

  const bitgetTick = parseExchangeWsMessage(
    'bitget',
    JSON.stringify({ arg: { instType: 'USDT-FUTURES', channel: 'ticker', instId: 'SOLUSDT' }, data: [{ instId: 'SOLUSDT', lastPr: '150.25', bidPr: '150.20', askPr: '150.30', ts: String(nowMs) }] }),
    nowMs
  );
  assert.ok(bitgetTick);
  assert.equal(bitgetTick.canonicalAssetId, 'SOL');
  assert.equal(bitgetTick.lastPrice, 150.25);

  const okxTick = parseExchangeWsMessage(
    'okx',
    JSON.stringify({ arg: { channel: 'tickers', instId: 'XRP-USDT-SWAP' }, data: [{ instId: 'XRP-USDT-SWAP', last: '0.625', bidPx: '0.6249', askPx: '0.6251', ts: String(nowMs) }] }),
    nowMs
  );
  assert.ok(okxTick);
  assert.equal(okxTick.canonicalAssetId, 'XRP');
  assert.equal(okxTick.lastPrice, 0.625);

  // Malformed payloads return null cleanly
  assert.equal(parseExchangeWsMessage('okx', 'not-json'), null);
  assert.equal(parseExchangeWsMessage('binance', 'pong'), null);

  // Mock WebSocket connection, message ingest, and graceful disconnect -> DEGRADED_REST_FALLBACK
  const listeners = new Map<string, Array<(ev: unknown) => void>>();
  const sentMessages: string[] = [];
  const fakeSocket: MinimalWebSocket = {
    readyState: 1,
    send: (data: string) => sentMessages.push(data),
    close: () => {
      fakeSocket.readyState = 3;
    },
    addEventListener: (type, fn) => {
      const arr = listeners.get(type) ?? [];
      arr.push(fn);
      listeners.set(type, arr);
    },
  };

  const manager = new MarketStreamManager(() => fakeSocket);
  manager.start({ exchanges: ['okx'], canonicalAssets: ['BTC'] });

  // Simulate open -> sends subscribe payload
  for (const fn of listeners.get('open') ?? []) fn({});
  assert.equal(sentMessages.length, 1);
  assert.ok(sentMessages[0].includes('BTC-USDT-SWAP'));

  // Simulate live tick message
  for (const fn of listeners.get('message') ?? []) {
    fn({
      data: JSON.stringify({
        arg: { channel: 'tickers', instId: 'BTC-USDT-SWAP' },
        data: [{ instId: 'BTC-USDT-SWAP', last: '95100', bidPx: '95099', askPx: '95101', ts: String(nowMs) }],
      }),
    });
  }
  const liveTick = manager.getLatestTick('okx', 'BTC');
  assert.ok(liveTick);
  assert.equal(liveTick.lastPrice, 95100);
  assert.equal(liveTick.transport, 'WEBSOCKET');

  // Simulate sudden drop -> transitions to DEGRADED_REST_FALLBACK
  for (const fn of listeners.get('close') ?? []) fn({});
  const degraded = manager.getStatus().exchanges.find((e) => e.exchange === 'okx');
  assert.equal(degraded?.state, 'DEGRADED_REST_FALLBACK');
  assert.equal(degraded?.transport, 'REST_FALLBACK');

  manager.stop();
  const stopped = manager.getStatus();
  assert.equal(stopped.active, false);
});

test('Phase C Background Worker: prevents overlapping scans, recovers stale locks, and resumes on startup', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctaquant-phasec-'));
  setWorkerDataDirForTests(tmpDir);
  setSignalConfigDataDirForTests(tmpDir);

  const worker = new BackgroundScanWorker();
  try {
    // 1. Overlapping scan lock test: slow first cycle blocks second concurrent cycle
    let releaseFirstCycle!: () => void;
    const firstCycleGate = new Promise<void>((resolve) => {
      releaseFirstCycle = resolve;
    });
    let executorCalls = 0;

    worker.setCycleExecutor(async () => {
      executorCalls += 1;
      await firstCycleGate;
      return {
        status: 'SUCCESS',
        evaluatedAssets: 2,
        preferredVenuesResolved: 2,
        errors: [],
        notes: ['Synthetic test cycle completed'],
      };
    });

    const firstPromise = worker.runCycle('MANUAL');
    // Allow first cycle to acquire lock and enter executor
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(worker.getLockInfo().locked, true);

    const overlapping = await worker.runCycle('SCHEDULED');
    assert.equal(overlapping.executed, false);
    assert.equal(overlapping.skippedLocked, true);
    assert.equal(overlapping.cycle.status, 'SKIPPED_LOCKED');

    releaseFirstCycle();
    const firstResult = await firstPromise;
    assert.equal(firstResult.executed, true);
    assert.equal(firstResult.skippedLocked, false);
    assert.equal(firstResult.cycle.status, 'SUCCESS');
    assert.equal(executorCalls, 1);
    assert.equal(worker.getLockInfo().locked, false);

    // 2. Stale lock recovery & restart auto-resume test
    saveAutoSignalConfig({ scanning: { enabled: true, intervalSec: 300 } });
    worker.start({ intervalSec: 300 });
    assert.equal(worker.getStatus().schedulerActive, true);
    // Simulate sudden container crash (stops timer without clearing desiredRunning on disk, leaves orphaned lock)
    const lockPath = path.join(tmpDir, 'worker-scan.lock');
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        lockId: 'LOCK-ORPHAN99',
        ownerPid: 999999, // dead PID
        acquiredAt: new Date(Date.now() - 400_000).toISOString(),
        expiresAt: new Date(Date.now() - 200_000).toISOString(),
        expiresAtMs: Date.now() - 200_000,
      }),
      'utf-8'
    );

    // Stop previous instance timer quietly & boot a fresh worker instance to simulate process restart
    worker.stop({ syncConfig: false });
    // Restore desiredRunning=true on persisted state as if crash occurred while running
    const statePath = path.join(tmpDir, 'worker-state.json');
    const savedState = JSON.parse(fs.readFileSync(statePath, 'utf-8')) as Record<string, unknown>;
    savedState.desiredRunning = true;
    fs.writeFileSync(statePath, JSON.stringify(savedState, null, 2), 'utf-8');

    const restartedWorker = new BackgroundScanWorker();
    try {
      const recovered = restartedWorker.initializeOnStartup();
      assert.equal(recovered.recoveredOnStartup, true);
      assert.equal(recovered.lock.locked, false);
      assert.ok(recovered.lock.staleRecoveredCount >= 1);
      assert.equal(recovered.schedulerActive, true);
      assert.equal(recovered.intervalSec, 300);
      assert.equal(recovered.deploymentLimitation.guarantees24x7, false);
      assert.equal(recovered.deploymentLimitation.scaleToZeroRisk, true);
      assert.equal(recovered.executionEnabled, false);
      assert.equal(recovered.signalApprovedDefault, false);
    } finally {
      restartedWorker.shutdown();
    }
  } finally {
    worker.resetForTests();
    setWorkerDataDirForTests(null);
    setSignalConfigDataDirForTests(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

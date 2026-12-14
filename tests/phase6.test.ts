import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runHistoricalBacktest } from '../server/engines/backtest.ts';
import {
  deleteHistoricalDataset,
  getHistoricalStorageStats,
  listHistoricalDatasets,
  loadHistoricalDataset,
  saveHistoricalCandles,
  setHistoricalDataDirForTests,
} from '../server/storage/historicalStore.ts';
import {
  closePaperTradeRecord,
  computeUnrealizedSnapshot,
  createPaperTradeRecord,
  listBacktestHistory,
  listPaperTrades,
  saveBacktestRun,
  setResearchDataDirForTests,
  updatePaperTradeJournal,
} from '../server/storage/researchStore.ts';
import { TIMEFRAME_MS, type BacktestConfig, type OhlcvCandle, type Timeframe } from '../src/types/market.ts';

function makeSyntheticCandles(
  count: number,
  timeframe: Timeframe,
  startMs: number,
  pattern: 'UPTREND_WAVES' | 'DOWNTREND_WAVES' = 'UPTREND_WAVES'
): OhlcvCandle[] {
  const step = TIMEFRAME_MS[timeframe];
  const candles: OhlcvCandle[] = [];
  let price = 100;

  for (let i = 0; i < count; i += 1) {
    const cycle = i % 14;
    const isUp = pattern === 'UPTREND_WAVES';
    const delta = isUp
      ? cycle < 9
        ? 0.9
        : -0.45
      : cycle < 9
        ? -0.9
        : 0.45;
    const open = price;
    const close = Math.max(10, open + delta);
    const high = Math.max(open, close) + 0.65;
    const low = Math.max(1, Math.min(open, close) - 0.55);
    const openTime = startMs + i * step;

    candles.push({
      openTime,
      closeTime: openTime + step - 1,
      open,
      high,
      low,
      close,
      volume: 1000 + (i % 7) * 200,
      quoteVolume: (1000 + (i % 7) * 200) * close,
      isClosed: true,
    });

    price = close;
  }

  return candles;
}

test('Phase 6 Persistent Historical Storage: merges closed candles, drops forming/invalid bars, detects gaps without fabrication, enforces path confinement', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctaquant-hist-'));
  try {
    setHistoricalDataDirForTests(tmpDir);

    const startMs = Date.now() - 200 * TIMEFRAME_MS['1h'];
    const batch1 = makeSyntheticCandles(100, '1h', startMs);
    // Add one forming candle and one malformed OHLC candle
    const formingCandle: OhlcvCandle = {
      ...batch1[99],
      openTime: batch1[99].openTime + TIMEFRAME_MS['1h'],
      closeTime: batch1[99].closeTime + TIMEFRAME_MS['1h'],
      isClosed: false,
    };
    const badOhlc: OhlcvCandle = {
      ...batch1[0],
      openTime: startMs - TIMEFRAME_MS['1h'],
      high: 10,
      low: 200,
      isClosed: true,
    };

    const res1 = saveHistoricalCandles({
      exchange: 'bybit',
      exchangeSymbol: 'BTCUSDT',
      timeframe: '1h',
      incomingCandles: [...batch1, formingCandle, badOhlc],
      source: 'Bybit Test Feed',
    });

    assert.equal(res1.summary.candleCount, 100);
    assert.equal(res1.addedCount, 100);
    assert.equal(res1.droppedInvalidOrFormingCount, 2);
    assert.equal(res1.summary.gapCount, 0);
    assert.equal(res1.summary.storageType, 'SERVER_PERSISTENT');

    // Merge second batch overlapping by 20 bars AND leaving an intentional 2-bar gap after bar 100
    const overlap = batch1.slice(80, 100);
    const afterGapStart = batch1[99].openTime + 3 * TIMEFRAME_MS['1h'];
    const batch2 = makeSyntheticCandles(40, '1h', afterGapStart);

    const res2 = saveHistoricalCandles({
      exchange: 'bybit',
      exchangeSymbol: 'BTCUSDT',
      timeframe: '1h',
      incomingCandles: [...overlap, ...batch2],
      source: 'Bybit Test Feed',
    });

    // Deduplicated: 100 + 40 = 140 (NOT 160), and gap is detected without fabricating the 2 missing bars!
    assert.equal(res2.summary.candleCount, 140);
    assert.equal(res2.addedCount, 40);
    assert.equal(res2.summary.gapCount, 1);
    assert.equal(res2.summary.missingIntervals, 2);

    const loaded = loadHistoricalDataset('bybit', 'BTCUSDT', '1h');
    assert.ok(loaded);
    assert.equal(loaded.candles.length, 140);
    assert.ok(loaded.candles.every((c) => c.isClosed === true));

    const stats = getHistoricalStorageStats();
    assert.equal(stats.datasetCount, 1);
    assert.equal(stats.totalStoredCandles, 140);
    assert.equal(stats.datasetsWithGaps, 1);

    // Path traversal / invalid symbol must throw
    assert.throws(() =>
      saveHistoricalCandles({
        exchange: 'bybit',
        exchangeSymbol: '../../etc/passwd',
        timeframe: '1h',
        incomingCandles: batch1,
        source: 'Bad',
      })
    );

    assert.equal(deleteHistoricalDataset('bybit', 'BTCUSDT', '1h'), true);
    assert.equal(listHistoricalDatasets().length, 0);
  } finally {
    setHistoricalDataDirForTests(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 6 Paper Trading & Trade Journal: persists positions, computes fees/slippage/funding/realized & unrealized P&L, rejects invalid geometry, enforces execution_enabled=false', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctaquant-research-'));
  try {
    setResearchDataDirForTests(tmpDir);

    // Invalid LONG geometry (stop above entry) must reject
    assert.throws(() =>
      createPaperTradeRecord({
        canonicalAssetId: 'BTC',
        exchange: 'binance',
        exchangeSymbol: 'BTCUSDT',
        timeframe: '1h',
        strategyTag: 'MTF-Breakout',
        direction: 'LONG',
        entryPrice: 100,
        stopLoss: 105,
        targetPrice: 115,
        positionSizeUsdt: 1000,
      })
    );

    // Valid LONG paper trade sized to $100 risk (2% stop -> $5,000 notional = 50 base units)
    const opened = createPaperTradeRecord({
      canonicalAssetId: 'BTC',
      exchange: 'binance',
      exchangeSymbol: 'BTCUSDT',
      timeframe: '1h',
      strategyTag: 'MTF-Breakout',
      direction: 'LONG',
      entryPrice: 100,
      stopLoss: 98,
      targetPrice: 106,
      positionSizeUsdt: 5000,
      accountCapitalRefUsdt: 10000,
      riskPctUsed: 1,
      feeBpsPerSide: 5,
      slippageBps: 4,
      fundingBpsPer8h: 2,
      notes: 'Clean HH/HL pullback',
    });

    assert.equal(opened.execution_enabled, false);
    assert.equal(opened.storageType, 'SERVER_PERSISTENT');
    assert.equal(opened.baseQuantity, 50);
    assert.equal(opened.riskAmountUsdt, 100);
    assert.equal(opened.riskRewardRatio, 3);
    assert.equal(opened.outcome, 'OPEN');

    // Unrealized mark-to-market snapshot with live price 104 (+4 * 50 = +$200 gross) after 16h (2 funding intervals)
    const entryMs = Date.parse(opened.entryTimestamp);
    const mtm = computeUnrealizedSnapshot({
      trade: opened,
      markPrice: 104,
      priceSource: 'Binance USD-M Test',
      fetchedAt: new Date(entryMs + 16 * 3600_000).toISOString(),
      error: null,
      nowMs: entryMs + 16 * 3600_000,
    });

    assert.equal(mtm.elapsedFundingIntervals, 2);
    assert.equal(mtm.accruedFundingUsdt, 2); // 5000 * 2bps * 2 / 10000 = $2
    assert.equal(mtm.unrealizedGrossPnlUsdt, 200);
    // Fees: (5000 + 5200) * 5bps = $5.10, Slippage: $2.00, Funding: $2.00 -> Net = 200 - 5.10 - 2 - 2 = 190.90
    assert.ok(mtm.unrealizedNetPnlUsdt !== null && Math.abs(mtm.unrealizedNetPnlUsdt - 190.9) < 0.01);
    assert.ok(mtm.unrealizedRMultiple !== null && Math.abs(mtm.unrealizedRMultiple - 1.909) < 0.01);

    // Unavailable mark price must return null unrealized P&L (never fabricated)
    const unavailableMtm = computeUnrealizedSnapshot({
      trade: opened,
      markPrice: null,
      priceSource: null,
      fetchedAt: new Date().toISOString(),
      error: 'Exchange timeout',
    });
    assert.equal(unavailableMtm.unrealizedNetPnlUsdt, null);
    assert.equal(unavailableMtm.error, 'Exchange timeout');

    // Update trade journal review
    const reviewed = updatePaperTradeJournal(opened.id, {
      reviewStatus: 'FOLLOWED_PLAN',
      reviewNotes: 'Held cleanly through mid-range consolidation',
      lessonsLearned: 'Respect 4h bias',
    });
    assert.ok(reviewed);
    assert.equal(reviewed.reviewStatus, 'FOLLOWED_PLAN');
    assert.ok(reviewed.reviewedAt !== null);

    // Close paper trade at target (106 -> +$300 gross)
    const closed = closePaperTradeRecord({
      id: opened.id,
      exitPrice: 106,
      exitReason: 'TARGET_REACHED',
      fundingUsdt: 2,
    });
    assert.ok(closed);
    assert.equal(closed.outcome, 'WIN');
    assert.equal(closed.grossPnlUsdt, 300);
    // Fees: (5000 + 5300) * 5bps = 5.15, Slippage: 2.00, Funding: 2.00 -> Net = 300 - 9.15 = 290.85
    assert.ok(closed.netPnlUsdt !== null && Math.abs(closed.netPnlUsdt - 290.85) < 0.01);
    assert.ok(closed.realizedRMultiple !== null && Math.abs(closed.realizedRMultiple - 2.9085) < 0.01);

    // Verify durable persistence on reload
    const persisted = listPaperTrades();
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].id, opened.id);
    assert.equal(persisted[0].outcome, 'WIN');
  } finally {
    setResearchDataDirForTests(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 6 Historical Backtesting: prevents look-ahead bias, accounts for all costs, runs OOS & Walk-Forward, blocks short data, and persists run history', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctaquant-bt-'));
  try {
    setResearchDataDirForTests(tmpDir);

    const startMs = Date.now() - 320 * TIMEFRAME_MS['1h'];
    const baseCandles = makeSyntheticCandles(280, '1h', startMs, 'UPTREND_WAVES');

    const baseConfig: BacktestConfig = {
      exchange: 'bybit',
      exchangeSymbol: 'BTCUSDT',
      timeframe: '1h',
      dataSource: 'PERSISTENT_STORE',
      initialCapitalUsdt: 10000,
      riskPerTradePct: 1,
      riskRewardRatio: 2,
      feeBpsPerSide: 5,
      spreadBps: 4,
      slippageBps: 5,
      fundingBpsPer8h: 1,
      mode: 'OUT_OF_SAMPLE',
      inSampleRatio: 0.7,
      walkForwardWindowsCount: 3,
    };

    // 1. Short dataset (< 120 candles) must BLOCK cleanly without fabricating bars
    const shortRes = runHistoricalBacktest(baseCandles.slice(0, 90), baseConfig);
    assert.equal(shortRes.status, 'BLOCKED');
    assert.ok(shortRes.blockingReasons.some((r) => r.includes('120')));

    // 2. Zero Look-Ahead Bias Proof:
    // Run full OOS backtest on baseCandles, then drastically mutate candles strictly AFTER the in-sample split index (bar 200..279).
    // The In-Sample trades & metrics MUST remain 100% bit-for-bit identical!
    const runOriginal = runHistoricalBacktest(baseCandles, baseConfig);
    assert.equal(runOriginal.status, 'COMPLETED');
    assert.ok(runOriginal.inSample !== null);
    assert.ok(runOriginal.outOfSample !== null);

    const mutatedFuture = baseCandles.map((c, idx) =>
      idx >= 200
        ? {
            ...c,
            open: c.open * 0.5,
            high: c.high * 0.5,
            low: c.low * 0.4,
            close: c.close * 0.45,
          }
        : c
    );
    const runMutatedFuture = runHistoricalBacktest(mutatedFuture, baseConfig);
    assert.equal(runMutatedFuture.status, 'COMPLETED');
    assert.deepEqual(runMutatedFuture.inSample, runOriginal.inSample);

    // 3. Date-range restriction flags cleanly when requested range exceeds stored coverage
    const rangeRes = runHistoricalBacktest(baseCandles, {
      ...baseConfig,
      startTime: startMs - 48 * TIMEFRAME_MS['1h'],
      endTime: baseCandles[baseCandles.length - 1].closeTime,
    });
    assert.equal(rangeRes.status, 'COMPLETED');
    assert.equal(rangeRes.rangeRestricted, true);
    assert.ok(rangeRes.rangeRestrictionNote !== null);

    // 4. Rolling Walk-Forward Testing (3 folds, Train IS -> unseen Test OOS)
    const wfRes = runHistoricalBacktest(baseCandles, {
      ...baseConfig,
      mode: 'WALK_FORWARD',
      walkForwardWindowsCount: 3,
    });
    assert.equal(wfRes.status, 'COMPLETED');
    assert.equal(wfRes.walkForwardWindows.length, 3);
    assert.ok(wfRes.walkForwardSummary !== null);
    assert.equal(wfRes.walkForwardSummary.windowsCount, 3);
    for (const w of wfRes.walkForwardWindows) {
      // Strictly causal: Test window always starts strictly AFTER Train window ends!
      assert.ok(w.testStartTime > w.trainEndTime);
      assert.ok(w.selectedRiskReward >= 1 && w.selectedRiskReward <= 5);
    }

    // 5. Verify cost decomposition on every trade (no negative fees/spread/slippage)
    for (const tr of runOriginal.trades) {
      assert.ok(tr.feesUsdt >= 0);
      assert.ok(tr.spreadUsdt >= 0);
      assert.ok(tr.slippageUsdt >= 0);
      assert.ok(tr.holdingBars >= 1);
      assert.ok(tr.holdingHours > 0);
    }

    // 6. Persist completed backtest runs to history store
    saveBacktestRun(runOriginal);
    saveBacktestRun(wfRes);
    const history = listBacktestHistory();
    assert.equal(history.length, 2);
  } finally {
    setResearchDataDirForTests(null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

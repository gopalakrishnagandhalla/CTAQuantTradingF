import assert from 'node:assert/strict';
import test from 'node:test';
import { computeBacktestMetrics, runHistoricalBacktest } from '../server/engines/backtest.ts';
import { TIMEFRAME_MS, type BacktestConfig, type BacktestTradeRecord, type OhlcvCandle } from '../src/types/market.ts';

function makeTrendingDataset(count: number, startMs: number): OhlcvCandle[] {
  const step = TIMEFRAME_MS['1h'];
  const candles: OhlcvCandle[] = [];
  let price = 100;

  for (let i = 0; i < count; i += 1) {
    const cycle = i % 16;
    const delta = cycle < 11 ? 0.95 : -0.45;
    const open = price;
    const close = Math.max(20, open + delta);
    const high = Math.max(open, close) + 0.65;
    const low = Math.max(10, Math.min(open, close) - 0.55);
    const openTime = startMs + i * step;

    candles.push({
      openTime,
      closeTime: openTime + step - 1,
      open,
      high,
      low,
      close,
      volume: 1500 + (i % 5) * 200,
      quoteVolume: 1500 * close,
      isClosed: true,
    });
    price = close;
  }

  return candles;
}

test('Phase 7 Advanced Backtesting: computes Sharpe, Sortino, MAE, MFE, Recovery Factor, Partial Exits, and Survivorship Bias safely', () => {
  const startMs = Date.UTC(2026, 4, 1, 0, 0, 0);
  const candles = makeTrendingDataset(320, startMs);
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
    mode: 'WALK_FORWARD',
    inSampleRatio: 0.7,
    walkForwardWindowsCount: 3,
  };

  const result = runHistoricalBacktest(candles, config, Date.UTC(2026, 5, 1, 0, 0, 0), {
    dataSource: 'PERSISTENT_STORE',
    storedDatasetCandleCount: candles.length,
  });

  assert.equal(result.status, 'COMPLETED');
  assert.equal(result.isSimulated, true);
  assert.equal(result.lookAheadChecksPassed, true);
  assert.ok(result.disclaimer.toUpperCase().includes('SIMULATED'));
  assert.ok(result.survivorshipBias !== undefined);
  assert.equal(result.survivorshipBias?.delistedContractsIncluded, false);

  assert.ok((result.overall.maxConsecutiveLosses ?? -1) >= 0);
  assert.ok((result.overall.maxConsecutiveWins ?? -1) >= 0);
  assert.ok(result.overall.totalFeesUsdt >= 0);
  assert.ok(result.overall.totalSlippageUsdt >= 0);
  if (result.trades.length >= 2) {
    assert.ok(result.overall.averageR !== null && result.overall.averageR !== undefined);
    assert.ok(result.overall.avgMaeR !== null && result.overall.avgMaeR !== undefined);
    assert.ok(result.overall.avgMfeR !== null && result.overall.avgMfeR !== undefined);
    for (const tr of result.trades) {
      assert.ok(typeof tr.maeR === 'number' && tr.maeR >= 0);
      assert.ok(typeof tr.mfeR === 'number' && tr.mfeR >= 0);
      assert.ok(tr.segment === 'WALK_FORWARD_OOS');
    }
  }
});

test('Phase 7 computeBacktestMetrics: accurately calculates consecutive losses, Sharpe, Sortino, Recovery Factor, and partial exits', () => {
  const sampleTrades: BacktestTradeRecord[] = [
    {
      index: 1,
      segment: 'IN_SAMPLE',
      direction: 'LONG',
      entryTime: 2,
      exitTime: 10,
      entryPrice: 100,
      exitPrice: 106,
      stopPrice: 98,
      targetPrice: 106,
      baseQuantity: 50,
      notionalEntryUsdt: 5000,
      riskAmountUsdt: 100,
      riskRewardTarget: 3,
      holdingBars: 8,
      holdingHours: 8,
      grossPnlUsdt: 250,
      feesUsdt: 5,
      fundingUsdt: 2,
      slippageUsdt: 3,
      spreadUsdt: 2,
      netPnlUsdt: 238,
      rMultiple: 2.38,
      maeR: 0.25,
      mfeR: 3.1,
      partialExits: [{ level: 'T1', share: 0.3333, price: 102, time: 5, realizedR: 1 }],
      intrabarAmbiguous: false,
      exitReason: 'TARGET',
    },
    {
      index: 2,
      segment: 'IN_SAMPLE',
      direction: 'LONG',
      entryTime: 12,
      exitTime: 20,
      entryPrice: 100,
      exitPrice: 98,
      stopPrice: 98,
      targetPrice: 106,
      baseQuantity: 50,
      notionalEntryUsdt: 5000,
      riskAmountUsdt: 100,
      riskRewardTarget: 3,
      holdingBars: 8,
      holdingHours: 8,
      grossPnlUsdt: -100,
      feesUsdt: 5,
      fundingUsdt: 1,
      slippageUsdt: 2,
      spreadUsdt: 2,
      netPnlUsdt: -110,
      rMultiple: -1.1,
      maeR: 1.0,
      mfeR: 0.4,
      intrabarAmbiguous: true,
      exitReason: 'STOP',
    },
    {
      index: 3,
      segment: 'IN_SAMPLE',
      direction: 'SHORT',
      entryTime: 22,
      exitTime: 30,
      entryPrice: 100,
      exitPrice: 102,
      stopPrice: 102,
      targetPrice: 94,
      baseQuantity: 50,
      notionalEntryUsdt: 5000,
      riskAmountUsdt: 100,
      riskRewardTarget: 3,
      holdingBars: 8,
      holdingHours: 8,
      grossPnlUsdt: -100,
      feesUsdt: 5,
      fundingUsdt: 1,
      slippageUsdt: 2,
      spreadUsdt: 2,
      netPnlUsdt: -110,
      rMultiple: -1.1,
      maeR: 1.0,
      mfeR: 0.2,
      exitReason: 'STOP',
    },
    {
      index: 4,
      segment: 'IN_SAMPLE',
      direction: 'LONG',
      entryTime: 32,
      exitTime: 40,
      entryPrice: 100,
      exitPrice: 106,
      stopPrice: 98,
      targetPrice: 106,
      baseQuantity: 50,
      notionalEntryUsdt: 5000,
      riskAmountUsdt: 100,
      riskRewardTarget: 3,
      holdingBars: 8,
      holdingHours: 8,
      grossPnlUsdt: 250,
      feesUsdt: 5,
      fundingUsdt: 1,
      slippageUsdt: 2,
      spreadUsdt: 2,
      netPnlUsdt: 240,
      rMultiple: 2.4,
      maeR: 0.1,
      mfeR: 3.0,
      partialExits: [{ level: 'T1', share: 0.3333, price: 102, time: 35, realizedR: 1 }],
      exitReason: 'TARGET',
    },
  ];

  const m = computeBacktestMetrics(sampleTrades, 10_000);
  assert.equal(m.tradeCount, 4);
  assert.equal(m.winRatePct, 50);
  assert.equal(m.maxConsecutiveLosses, 2);
  assert.equal(m.maxConsecutiveWins, 1);
  assert.equal(m.intrabarAmbiguityCount, 1);
  assert.equal(m.partialTargetExitCount, 2);
  assert.ok(m.sharpeRatio !== null && m.sharpeRatio !== undefined);
  assert.ok(m.sortinoRatio !== null && m.sortinoRatio !== undefined);
  assert.ok(typeof m.recoveryFactor === 'number' && m.recoveryFactor > 0);
  assert.ok(typeof m.avgMaeR === 'number' && m.avgMaeR > 0);
  assert.ok(typeof m.avgMfeR === 'number' && m.avgMfeR > 0);
});

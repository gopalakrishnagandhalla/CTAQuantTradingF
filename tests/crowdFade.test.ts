import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  advanceCrowdFadeTrade,
  applyFunding,
  canOpenForAsset,
  detectCrowdExtreme,
  HOUR_MS,
  openCrowdFadeTrade,
  stopFraction,
  summarizeCrowdFade,
} from '../server/engines/crowdFade.ts';
import type { PriceBar } from '../server/providers/binancePositioning.ts';
import { listCrowdFadeTrades, setCrowdFadeDataDirForTests } from '../server/storage/crowdFadeStore.ts';
import { type CrowdFadeDeps, CrowdFadeWorker } from '../server/worker/crowdFadeWorker.ts';

const T0 = Date.UTC(2026, 5, 1);
const MIN = 60_000;

/** 30+ days of calm readings around 1.0, ending with `last` at T0. */
function ratios(last: number[], hours = 740): Map<number, number> {
  const map = new Map<number, number>();
  for (let i = 0; i < hours; i += 1) map.set(T0 - i * HOUR_MS, i % 2 ? 1.02 : 0.98);
  last.forEach((v, i) => map.set(T0 - (last.length - 1 - i) * HOUR_MS, v));
  return map;
}

function bar(openTime: number, open: number, high: number, low: number, close: number): PriceBar {
  return { openTime, open, high, low, close };
}

function trade(direction: 'LONG' | 'SHORT', nowMs = T0) {
  return openCrowdFadeTrade({
    asset: 'BTC',
    symbol: 'BTCUSDT',
    direction,
    signalHourMs: T0,
    longShortRatio: 2,
    zScore: 3,
    entryPrice: 100,
    riskFraction: 0.02,
    nowMs,
  });
}

test('crowd fade: takes the side opposite the crowd, only on the first extreme hour', () => {
  assert.equal(detectCrowdExtreme(ratios([1, 1.3]), T0)?.direction, 'SHORT');
  assert.equal(detectCrowdExtreme(ratios([1, 0.7]), T0)?.direction, 'LONG');
  assert.equal(detectCrowdExtreme(ratios([1.3, 1.3]), T0), null);
  assert.equal(detectCrowdExtreme(ratios([1, 1.01]), T0), null);
});

test('crowd fade: no signal without enough history or with a missing reading', () => {
  assert.equal(detectCrowdExtreme(ratios([1, 1.3], 500), T0), null);
  const gap = ratios([1, 1.3]);
  gap.delete(T0 - HOUR_MS);
  assert.equal(detectCrowdExtreme(gap, T0), null);
});

test('crowd fade: stop distance follows volatility and stays inside its limits', () => {
  const series = (move: number) =>
    Array.from({ length: 721 }, (_, i) => bar(T0 + i * HOUR_MS, 100, 100, 100, i % 2 ? 100 * (1 + move) : 100));
  const normal = stopFraction(series(0.005));
  assert.ok(normal !== null && Math.abs(normal - 1.5 * 0.005 * Math.sqrt(24)) < 0.0005);
  assert.equal(stopFraction(series(0.00001)), 0.005);
  assert.equal(stopFraction(series(0.1)), 0.1);
  assert.equal(stopFraction(series(0.005).slice(0, 400)), null);
});

test('crowd fade: levels are 1:3 on the correct sides', () => {
  const long = trade('LONG');
  assert.deepEqual([long.stopPrice, long.targetPrice], [98, 106]);
  const short = trade('SHORT');
  assert.deepEqual([short.stopPrice, short.targetPrice], [102, 94]);
});

test('crowd fade: exits at target, stop, gap and time, assuming the stop when both are touched', () => {
  const at = (n: number) => T0 + n * MIN;
  const target = advanceCrowdFadeTrade(trade('SHORT'), [bar(at(0), 100, 101, 99, 99), bar(at(1), 99, 99, 93, 94)]);
  assert.equal(target.exitReason, 'TARGET');
  assert.ok(Math.abs((target.grossR ?? 0) - 3) < 1e-9);
  assert.ok(Math.abs((target.netR ?? 0) - (3 - 0.0014 / 0.02)) < 1e-9);

  const both = advanceCrowdFadeTrade(trade('LONG'), [bar(at(0), 100, 107, 97, 105)]);
  assert.equal(both.exitReason, 'STOP');
  assert.ok(Math.abs((both.grossR ?? 0) + 1) < 1e-9);

  const gap = advanceCrowdFadeTrade(trade('LONG'), [bar(at(0), 96, 97, 95, 96)]);
  assert.ok(Math.abs((gap.grossR ?? 0) + 2) < 1e-9);

  const time = advanceCrowdFadeTrade(trade('LONG'), [bar(T0 + 240 * HOUR_MS, 101, 110, 90, 100)]);
  assert.equal(time.exitReason, 'TIME');
  assert.ok(Math.abs((time.grossR ?? 0) - 0.5) < 1e-9);
});

test('crowd fade: price before the entry minute cannot close the trade', () => {
  const t = trade('LONG', T0 + 30_000);
  const after = advanceCrowdFadeTrade(t, [bar(T0, 100, 100, 90, 100), bar(T0 + MIN, 100, 101, 99, 100)]);
  assert.equal(after.status, 'OPEN');
  assert.equal(after.checkedUntilMs, T0 + 2 * MIN);
});

test('crowd fade: funding is paid by longs and received by shorts when positive', () => {
  const close = (d: 'LONG' | 'SHORT') => advanceCrowdFadeTrade(trade(d), [bar(T0 + 240 * HOUR_MS, 100, 100, 100, 100)]);
  assert.ok(Math.abs((applyFunding(close('LONG'), [0.0001, 0.0001]).fundingR ?? 0) + 0.01) < 1e-9);
  assert.ok(Math.abs((applyFunding(close('SHORT'), [0.0001, 0.0001]).fundingR ?? 0) - 0.01) < 1e-9);
});

test('crowd fade: one position per coin and no re-entry in the exit hour', () => {
  const open = trade('LONG');
  assert.equal(canOpenForAsset([open], 'BTC', T0 + 5 * HOUR_MS), false);
  assert.equal(canOpenForAsset([open], 'ETH', T0 + 5 * HOUR_MS), true);
  const closed = { ...open, status: 'CLOSED' as const, closedAtMs: T0 + 2.5 * HOUR_MS };
  assert.equal(canOpenForAsset([closed], 'BTC', T0 + 3 * HOUR_MS), false);
  assert.equal(canOpenForAsset([closed], 'BTC', T0 + 4 * HOUR_MS), true);
});

test('crowd fade: summary counts drawdown and losing runs in closing order', () => {
  const make = (netR: number, n: number) => ({
    ...trade('LONG'),
    id: `t${n}`,
    status: 'CLOSED' as const,
    exitReason: netR > 2 ? ('TARGET' as const) : ('STOP' as const),
    closedAtMs: T0 + n,
    netR,
  });
  const s = summarizeCrowdFade([make(-1, 3), make(3, 1), make(-1, 2), make(1, 4)]);
  assert.deepEqual(
    [s.closed, s.winRatePct, s.fullTargetPct, s.averageNetR, s.maxDrawdownR, s.longestLosingRun],
    [4, 50, 25, 0.5, 2, 2]
  );
});

async function withWorker(
  overrides: Partial<CrowdFadeDeps>,
  run: (ctx: { make: () => CrowdFadeWorker; clock: { now: number }; sent: string[] }) => Promise<void>
): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'crowd-fade-'));
  setCrowdFadeDataDirForTests(dir);
  const clock = { now: T0 + 3 * MIN };
  const sent: string[] = [];
  const history = ratios([1, 1.3]);
  const deps: Partial<CrowdFadeDeps> = {
    now: () => clock.now,
    fetchRatio: async (symbol, start, end) => ({
      data: [...history]
        .filter(([t]) => t >= start && t <= end)
        .map(([timeMs, ratio]) => ({ timeMs, ratio: symbol === 'BTCUSDT' ? ratio : 1 + (timeMs % 7) / 1000 })),
      error: null,
    }),
    fetchBars: async (_symbol, interval, start, limit) => {
      const step = interval === '1h' ? HOUR_MS : MIN;
      const data: PriceBar[] = [];
      for (let t = start; t <= clock.now && data.length < limit; t += step) {
        const p = interval === '1m' && t >= T0 + 60 * MIN ? 50 : 100 + ((t / HOUR_MS) % 2) * 0.5;
        data.push(bar(t, p, p, p, p));
      }
      return { data, error: null };
    },
    fetchFunding: async () => ({ data: [0.0001], error: null }),
    telegramEnabled: () => true,
    sendTelegram: async (text) => {
      sent.push(text);
      return { ok: true, error: null };
    },
    ...overrides,
  };
  try {
    await run({ make: () => new CrowdFadeWorker(deps), clock, sent });
  } finally {
    setCrowdFadeDataDirForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('crowd fade worker: opens once, survives a restart, closes, and alerts once each', async () => {
  await withWorker({}, async ({ make, clock, sent }) => {
    const first = make();
    await first.tick();
    await first.tick();
    await make().tick();
    let trades = listCrowdFadeTrades();
    assert.equal(trades.length, 1);
    assert.equal(trades[0].asset, 'BTC');
    assert.equal(trades[0].direction, 'SHORT');
    assert.equal(sent.length, 1);
    assert.match(sent[0], /PAPER ONLY/);
    assert.match(sent[0], /No order was placed/);

    clock.now = T0 + 65 * MIN;
    await make().tick();
    trades = listCrowdFadeTrades();
    assert.equal(trades[0].exitReason, 'TARGET');
    assert.ok((trades[0].fundingR ?? 0) > 0);
    assert.equal(sent.length, 2);
    await make().tick();
    assert.equal(sent.length, 2);

    const report = first.report();
    assert.equal(report.stats.closed, 1);
    assert.equal(report.execution_enabled, false);
    assert.equal(report.signal_approved, false);
  });
});

test('crowd fade worker: a price outage delays the entry, an old signal is never entered', async () => {
  let down = true;
  const bars: CrowdFadeDeps['fetchBars'] = async (_s, _i, start, limit) => {
    if (down) return { data: [], error: 'binance HTTP 451' };
    return {
      data: Array.from({ length: Math.min(limit, 723) }, (_, i) => {
        const p = i % 2 ? 100.5 : 100;
        return bar(start + i * HOUR_MS, p, p, p, p);
      }),
      error: null,
    };
  };
  await withWorker({ fetchBars: bars }, async ({ make, clock }) => {
    const worker = make();
    await worker.tick();
    assert.equal(listCrowdFadeTrades().length, 0);
    assert.match(worker.report().assets[0].error ?? '', /451/);
    down = false;
    clock.now += 6 * MIN;
    await worker.tick();
    assert.equal(listCrowdFadeTrades().length, 1);
    assert.equal(worker.report().assets[0].error, null);
  });
  await withWorker({}, async ({ make, clock }) => {
    clock.now = T0 + 3 * HOUR_MS;
    await make().tick();
    assert.equal(listCrowdFadeTrades().length, 0);
  });
});

test('crowd fade worker: failed Telegram sends are retried, and nothing is sent when Telegram is off', async () => {
  let calls = 0;
  const flaky: CrowdFadeDeps['sendTelegram'] = async () => ((calls += 1) < 2 ? { ok: false, error: 'x' } : { ok: true, error: null });
  await withWorker({ sendTelegram: flaky }, async ({ make }) => {
    await make().tick();
    assert.equal(listCrowdFadeTrades()[0].openAlert.state, 'PENDING');
    await make().tick();
    assert.equal(listCrowdFadeTrades()[0].openAlert.state, 'SENT');
  });
  await withWorker({ telegramEnabled: () => false }, async ({ make, sent }) => {
    await make().tick();
    assert.equal(listCrowdFadeTrades()[0].openAlert.state, 'OFF');
    assert.equal(sent.length, 0);
  });
});

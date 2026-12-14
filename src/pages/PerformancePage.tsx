import React, { useMemo } from 'react';
import { AutomatedSignalPerformancePanel } from '../components/AutomatedSignalPerformancePanel.tsx';
import { StatusBadge } from '../components/StatusBadge.tsx';
import type {
  BacktestResult,
  FullAnalysisReport,
  PaperTrade,
  PaperTradeUnrealizedSnapshot,
  ResearchJournalEntry,
  ScannerRunResult,
} from '../types/market.ts';
import { formatNumber, formatPct, formatUsdCompact } from '../utils/format.ts';

interface PerformancePageProps {
  apiBaseUrl: string;
  recentAnalyses: FullAnalysisReport[];
  lastScannerRun: ScannerRunResult | null;
  scannerHistory: ScannerRunResult[];
  journal: ResearchJournalEntry[];
  paperTrades: PaperTrade[];
  paperUnrealized: Record<string, PaperTradeUnrealizedSnapshot>;
  lastBacktest: BacktestResult | null;
  backtestHistory: BacktestResult[];
}

interface GroupedTradeStats {
  key: string;
  trades: number;
  wins: number;
  losses: number;
  winRatePct: number;
  netPnl: number;
  profitFactor: number | null;
  expectancy: number;
}

function aggregatePaperTrades(
  trades: PaperTrade[],
  keyFn: (t: PaperTrade) => string
): GroupedTradeStats[] {
  const map = new Map<string, PaperTrade[]>();
  for (const t of trades) {
    const k = keyFn(t);
    const list = map.get(k) ?? [];
    list.push(t);
    map.set(k, list);
  }
  return Array.from(map.entries())
    .map(([key, list]) => {
      const wins = list.filter((t) => (t.netPnlUsdt ?? 0) > 0.01);
      const losses = list.filter((t) => (t.netPnlUsdt ?? 0) < -0.01);
      const grossProfit = wins.reduce((s, t) => s + (t.netPnlUsdt ?? 0), 0);
      const grossLoss = Math.abs(losses.reduce((s, t) => s + (t.netPnlUsdt ?? 0), 0));
      const netPnl = list.reduce((s, t) => s + (t.netPnlUsdt ?? 0), 0);
      return {
        key,
        trades: list.length,
        wins: wins.length,
        losses: losses.length,
        winRatePct: list.length > 0 ? (wins.length / list.length) * 100 : 0,
        netPnl,
        profitFactor: grossLoss > 0 ? grossProfit / grossLoss : null,
        expectancy: list.length > 0 ? netPnl / list.length : 0,
      };
    })
    .sort((a, b) => b.trades - a.trades);
}

interface GroupedBacktestStats {
  key: string;
  runs: number;
  totalTrades: number;
  avgNetReturnPct: number;
  avgMaxDdPct: number;
  avgProfitFactor: number | null;
  avgExpectancyUsdt: number | null;
}

function aggregateBacktests(
  runs: BacktestResult[],
  keyFn: (r: BacktestResult) => string
): GroupedBacktestStats[] {
  const completed = runs.filter((r) => r.status === 'COMPLETED');
  const map = new Map<string, BacktestResult[]>();
  for (const r of completed) {
    const k = keyFn(r);
    const list = map.get(k) ?? [];
    list.push(r);
    map.set(k, list);
  }
  return Array.from(map.entries())
    .map(([key, list]) => {
      const pfs = list
        .map((r) => r.overall.profitFactor)
        .filter((v): v is number => v !== null && Number.isFinite(v));
      const exps = list
        .map((r) => r.overall.expectancyUsdt)
        .filter((v): v is number => v !== null && Number.isFinite(v));
      return {
        key,
        runs: list.length,
        totalTrades: list.reduce((s, r) => s + r.overall.tradeCount, 0),
        avgNetReturnPct: list.reduce((s, r) => s + r.overall.totalNetReturnPct, 0) / list.length,
        avgMaxDdPct: list.reduce((s, r) => s + r.overall.maxDrawdownPct, 0) / list.length,
        avgProfitFactor: pfs.length > 0 ? pfs.reduce((s, v) => s + v, 0) / pfs.length : null,
        avgExpectancyUsdt: exps.length > 0 ? exps.reduce((s, v) => s + v, 0) / exps.length : null,
      };
    })
    .sort((a, b) => b.runs - a.runs);
}

export const PerformancePage: React.FC<PerformancePageProps> = ({
  apiBaseUrl,
  recentAnalyses,
  lastScannerRun,
  scannerHistory,
  journal,
  paperTrades,
  paperUnrealized,
  lastBacktest,
  backtestHistory,
}) => {
  /* =========================================================================
   * DATASET 1: SCANNER & RESEARCH CANDIDATE FILTER STATISTICS
   * Strictly segregated — NEVER calculates win rates or reports candidates as wins!
   * ========================================================================= */
  const scannerStats = useMemo(() => {
    const runs = scannerHistory.length > 0 ? scannerHistory : lastScannerRun ? [lastScannerRun] : [];
    const allScanCandidates = runs.flatMap((r) => r.candidates);
    const passedScan = allScanCandidates.filter((c) => c.overallStatus === 'FILTERS_PASSED').length;
    const rejectedScan = allScanCandidates.filter((c) => c.overallStatus === 'REJECTED').length;
    const blockedScan = allScanCandidates.filter((c) => c.overallStatus === 'BLOCKED').length;

    const labPassed = recentAnalyses.filter((a) => a.verification.overallStatus === 'PASS').length;
    const labFailed = recentAnalyses.length - labPassed;

    const totalCandidates = allScanCandidates.length + recentAnalyses.length;
    const totalPassed = passedScan + labPassed;
    const totalNotPassed = rejectedScan + blockedScan + labFailed;

    const byExchangeMap = new Map<string, { total: number; passed: number; rejected: number; blocked: number }>();
    for (const c of allScanCandidates) {
      const ex = (c.evaluatedExchange ?? 'UNMAPPED').toUpperCase();
      const cur = byExchangeMap.get(ex) ?? { total: 0, passed: 0, rejected: 0, blocked: 0 };
      cur.total += 1;
      if (c.overallStatus === 'FILTERS_PASSED') cur.passed += 1;
      else if (c.overallStatus === 'BLOCKED') cur.blocked += 1;
      else cur.rejected += 1;
      byExchangeMap.set(ex, cur);
    }

    const byTimeframeMap = new Map<string, { runs: number; evaluated: number; passed: number }>();
    for (const r of runs) {
      const tf = r.config.primaryTimeframe;
      const cur = byTimeframeMap.get(tf) ?? { runs: 0, evaluated: 0, passed: 0 };
      cur.runs += 1;
      cur.evaluated += r.evaluatedCount;
      cur.passed += r.passedFiltersCount;
      byTimeframeMap.set(tf, cur);
    }

    return {
      runsCount: runs.length,
      totalCandidates,
      totalPassed,
      totalNotPassed,
      rejectedScan,
      blockedScan,
      filterPassRatePct: totalCandidates > 0 ? (totalPassed / totalCandidates) * 100 : null,
      journalCount: journal.length,
      byExchange: Array.from(byExchangeMap.entries()).sort((a, b) => b[1].total - a[1].total),
      byTimeframe: Array.from(byTimeframeMap.entries()),
    };
  }, [scannerHistory, lastScannerRun, recentAnalyses, journal]);

  /* =========================================================================
   * DATASET 2: PAPER-TRADING PERFORMANCE (Realized Closed Outcomes ONLY)
   * ========================================================================= */
  const paperStats = useMemo(() => {
    const closed = paperTrades.filter((t) => t.outcome !== 'OPEN');
    const open = paperTrades.filter((t) => t.outcome === 'OPEN');
    const winners = closed.filter((t) => (t.netPnlUsdt ?? 0) > 0.01);
    const losers = closed.filter((t) => (t.netPnlUsdt ?? 0) < -0.01);
    const grossProfit = winners.reduce((s, t) => s + (t.netPnlUsdt ?? 0), 0);
    const grossLoss = Math.abs(losers.reduce((s, t) => s + (t.netPnlUsdt ?? 0), 0));
    const realizedNetPnl = closed.reduce((s, t) => s + (t.netPnlUsdt ?? 0), 0);
    const totalFees = closed.reduce((s, t) => s + t.estimatedFeesUsdt, 0);
    const totalSlippage = closed.reduce((s, t) => s + t.estimatedSlippageUsdt, 0);
    const totalFunding = closed.reduce((s, t) => s + t.estimatedFundingUsdt, 0);

    const chronological = [...closed].sort(
      (a, b) => Date.parse(a.exitTimestamp ?? a.entryTimestamp) - Date.parse(b.exitTimestamp ?? b.entryTimestamp)
    );

    let cumulative = 0;
    let peak = 0;
    let maxDdUsdt = 0;
    const baseRefCapital = closed.find((t) => t.accountCapitalRefUsdt)?.accountCapitalRefUsdt ?? 10000;
    let peakEquity = baseRefCapital;
    let maxDdPct = 0;
    const curve: Array<{ idx: number; equity: number }> = [{ idx: 0, equity: baseRefCapital }];

    chronological.forEach((tr, i) => {
      cumulative += tr.netPnlUsdt ?? 0;
      if (cumulative > peak) peak = cumulative;
      const ddUsdt = peak - cumulative;
      if (ddUsdt > maxDdUsdt) maxDdUsdt = ddUsdt;

      const eq = baseRefCapital + cumulative;
      if (eq > peakEquity) peakEquity = eq;
      const ddPct = peakEquity > 0 ? ((peakEquity - eq) / peakEquity) * 100 : 0;
      if (ddPct > maxDdPct) maxDdPct = ddPct;
      curve.push({ idx: i + 1, equity: eq });
    });

    const rValues = closed
      .map((t) => t.realizedRMultiple)
      .filter((r): r is number => r !== null && Number.isFinite(r));

    let unrealizedNetTotal = 0;
    let unrealizedPricedCount = 0;
    for (const t of open) {
      const snap = paperUnrealized[t.id];
      if (snap && snap.unrealizedNetPnlUsdt !== null) {
        unrealizedNetTotal += snap.unrealizedNetPnlUsdt;
        unrealizedPricedCount += 1;
      }
    }

    return {
      totalRecorded: paperTrades.length,
      closedCount: closed.length,
      openCount: open.length,
      wins: winners.length,
      losses: losers.length,
      winRatePct: closed.length > 0 ? (winners.length / closed.length) * 100 : null,
      realizedNetPnl,
      unrealizedNetTotal,
      unrealizedPricedCount,
      profitFactor: grossLoss > 0 ? grossProfit / grossLoss : null,
      expectancyUsdt: closed.length > 0 ? realizedNetPnl / closed.length : null,
      expectancyR: rValues.length > 0 ? rValues.reduce((s, r) => s + r, 0) / rValues.length : null,
      maxDdUsdt,
      maxDdPct,
      totalCostDrag: totalFees + totalSlippage + totalFunding,
      curve,
      byExchange: aggregatePaperTrades(closed, (t) => t.exchange.toUpperCase()),
      byTimeframe: aggregatePaperTrades(closed, (t) => t.timeframe),
      byStrategy: aggregatePaperTrades(closed, (t) => t.strategyTag || 'Untagged'),
    };
  }, [paperTrades, paperUnrealized]);

  /* =========================================================================
   * DATASET 3: HISTORICAL BACKTESTING PERFORMANCE (Strictly Segregated)
   * ========================================================================= */
  const backtestStats = useMemo(() => {
    const runs = backtestHistory.length > 0 ? backtestHistory : lastBacktest ? [lastBacktest] : [];
    const completed = runs.filter((r) => r.status === 'COMPLETED');
    return {
      completedCount: completed.length,
      latest: completed[0] ?? null,
      byExchange: aggregateBacktests(completed, (r) => r.config.exchange.toUpperCase()),
      byTimeframe: aggregateBacktests(completed, (r) => r.config.timeframe),
    };
  }, [backtestHistory, lastBacktest]);

  const renderPaperCurve = (curve: Array<{ idx: number; equity: number }>) => {
    if (curve.length < 2) {
      return <div className="text-xs text-slate-500 p-3">Close at least one paper trade to plot realized paper equity.</div>;
    }
    const w = 640;
    const h = 130;
    const pad = 20;
    const vals = curve.map((p) => p.equity);
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    const span = Math.max(max - min, 1);
    const pts = curve
      .map((pt, i) => {
        const x = pad + (i / (curve.length - 1)) * (w - pad * 2);
        const y = pad + ((max - pt.equity) / span) * (h - pad * 2);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');
    return (
      <svg viewBox={`0 0 ${w} ${h}`} className="w-full h-32 bg-[#080E1A] border border-[#1A2844] rounded">
        <polyline fill="none" stroke="#14B8A6" strokeWidth={2} points={pts} />
        <text x={pad} y={13} fill="#94A3B8" fontSize="9" fontFamily="IBM Plex Mono, monospace">
          Peak: ${max.toFixed(2)} · Low: ${min.toFixed(2)}
        </text>
      </svg>
    );
  };

  return (
    <div className="space-y-6">
      <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4">
        <h1 className="text-lg font-semibold text-slate-100">Performance Analytics (Strictly Segregated Datasets)</h1>
        <p className="text-xs text-slate-400 mt-0.5">
          Scanner filter statistics, realized paper-trading performance, historical backtesting results, and automated research signal lifecycle outcomes are stored and calculated in four separate panels. Candidate counts are NEVER reported as trading wins.
        </p>
      </div>

      {/* ============================================================
          SECTION A: SCANNER & RESEARCH CANDIDATE FILTER STATISTICS
          ============================================================ */}
      <section className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1A2844] pb-2">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">
              A. Scanner &amp; Research Candidate Filter Statistics (Non-Execution Audit)
            </h2>
            <p className="text-[11px] text-slate-400">
              Tracks how many discovered assets passed or failed deterministic filters. Passing filters is NOT a trade win.
            </p>
          </div>
          <StatusBadge label="FILTER AUDIT ONLY · NO WIN RATE" tone="neutral" />
        </div>

        <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3 text-xs">
          <div className="p-3 bg-[#080E1A] border border-[#1A2844] rounded">
            <div className="text-slate-400">Scanner Runs Audited</div>
            <div className="mt-1 text-lg font-semibold tabular text-slate-100">{scannerStats.runsCount}</div>
          </div>
          <div className="p-3 bg-[#080E1A] border border-[#1A2844] rounded">
            <div className="text-slate-400">Total Candidates Audited</div>
            <div className="mt-1 text-lg font-semibold tabular text-slate-100">{scannerStats.totalCandidates}</div>
          </div>
          <div className="p-3 bg-[#080E1A] border border-[#1A2844] rounded">
            <div className="text-slate-400">Filters Passed</div>
            <div className="mt-1 text-lg font-semibold tabular text-emerald-400">{scannerStats.totalPassed}</div>
          </div>
          <div className="p-3 bg-[#080E1A] border border-[#1A2844] rounded">
            <div className="text-slate-400">Rejected / Blocked</div>
            <div className="mt-1 text-lg font-semibold tabular text-rose-400">{scannerStats.totalNotPassed}</div>
          </div>
          <div className="p-3 bg-[#080E1A] border border-[#1A2844] rounded">
            <div className="text-slate-400">Filter Pass Rate (Not Win Rate)</div>
            <div className="mt-1 text-lg font-semibold tabular text-slate-200">
              {scannerStats.filterPassRatePct !== null ? `${scannerStats.filterPassRatePct.toFixed(1)}%` : 'Not Available'}
            </div>
          </div>
          <div className="p-3 bg-[#080E1A] border border-[#1A2844] rounded">
            <div className="text-slate-400">Research Journal Snapshots</div>
            <div className="mt-1 text-lg font-semibold tabular text-slate-100">{scannerStats.journalCount}</div>
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs">
          <div className="bg-[#080E1A] border border-[#1A2844] rounded p-3">
            <div className="font-medium text-slate-200 mb-2">Candidate Filter Audit by Exchange</div>
            {scannerStats.byExchange.length === 0 ? (
              <div className="text-slate-500">Run a scan in Live Market Scanner to populate exchange filter statistics.</div>
            ) : (
              <div className="space-y-1.5 tabular">
                {scannerStats.byExchange.map(([ex, v]) => (
                  <div key={ex} className="flex justify-between text-slate-300">
                    <span>{ex}</span>
                    <span>
                      {v.total} audited · <span className="text-emerald-400">{v.passed} passed</span> ·{' '}
                      <span className="text-rose-400">{v.rejected} rej</span> ·{' '}
                      <span className="text-amber-300">{v.blocked} blk</span>
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
          <div className="bg-[#080E1A] border border-[#1A2844] rounded p-3">
            <div className="font-medium text-slate-200 mb-2">Scanner Runs by Timeframe</div>
            {scannerStats.byTimeframe.length === 0 ? (
              <div className="text-slate-500">No scanner runs recorded yet.</div>
            ) : (
              <div className="space-y-1.5 tabular">
                {scannerStats.byTimeframe.map(([tf, v]) => (
                  <div key={tf} className="flex justify-between text-slate-300">
                    <span>{tf}</span>
                    <span>
                      {v.runs} run(s) · {v.evaluated} deep-eval ·{' '}
                      <span className="text-emerald-400">{v.passed} passed filters</span>
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </section>

      {/* ============================================================
          SECTION B: PAPER-TRADING PERFORMANCE (REALIZED OUTCOMES)
          ============================================================ */}
      <section className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1A2844] pb-2">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">
              B. Paper-Trading Performance (Realized Closed Outcomes Only)
            </h2>
            <p className="text-[11px] text-slate-400">
              Calculated strictly from closed paper trades with recorded exit prices, fees, slippage, and funding. Open unrealized P&amp;L is kept separate.
            </p>
          </div>
          <StatusBadge label="SIMULATED PAPER LEDGER" tone="warn" />
        </div>

        <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-8 gap-3 text-xs">
          <div className="p-3 bg-[#080E1A] border border-[#1A2844] rounded">
            <div className="text-slate-400">Closed / Total</div>
            <div className="mt-1 text-base font-semibold tabular text-slate-100">
              {paperStats.closedCount} <span className="text-xs text-slate-500">/ {paperStats.totalRecorded}</span>
            </div>
          </div>
          <div className="p-3 bg-[#080E1A] border border-[#1A2844] rounded">
            <div className="text-slate-400">Wins / Losses</div>
            <div className="mt-1 text-base font-semibold tabular text-slate-100">
              <span className="text-emerald-400">{paperStats.wins}</span> /{' '}
              <span className="text-rose-400">{paperStats.losses}</span>
            </div>
          </div>
          <div className="p-3 bg-[#080E1A] border border-[#1A2844] rounded">
            <div className="text-slate-400">Realized Win Rate</div>
            <div className="mt-1 text-base font-semibold tabular text-slate-100">
              {paperStats.winRatePct !== null ? `${paperStats.winRatePct.toFixed(1)}%` : 'Not Available'}
            </div>
          </div>
          <div className="p-3 bg-[#080E1A] border border-[#1A2844] rounded">
            <div className="text-slate-400">Realized Net P&amp;L</div>
            <div
              className={`mt-1 text-base font-semibold tabular ${
                paperStats.realizedNetPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'
              }`}
            >
              {paperStats.closedCount > 0 ? formatUsdCompact(paperStats.realizedNetPnl) : 'Not Available'}
            </div>
          </div>
          <div className="p-3 bg-[#080E1A] border border-[#1A2844] rounded">
            <div className="text-slate-400">Open Unrealized</div>
            <div
              className={`mt-1 text-base font-semibold tabular ${
                paperStats.unrealizedPricedCount === 0
                  ? 'text-slate-500'
                  : paperStats.unrealizedNetTotal >= 0
                    ? 'text-emerald-400'
                    : 'text-rose-400'
              }`}
            >
              {paperStats.openCount === 0
                ? 'No Open'
                : paperStats.unrealizedPricedCount > 0
                  ? formatUsdCompact(paperStats.unrealizedNetTotal)
                  : 'Refresh MTM'}
            </div>
          </div>
          <div className="p-3 bg-[#080E1A] border border-[#1A2844] rounded">
            <div className="text-slate-400">Profit Factor</div>
            <div className="mt-1 text-base font-semibold tabular text-slate-100">
              {paperStats.profitFactor !== null ? formatNumber(paperStats.profitFactor, 2) : 'Not Available'}
            </div>
          </div>
          <div className="p-3 bg-[#080E1A] border border-[#1A2844] rounded">
            <div className="text-slate-400">Expectancy</div>
            <div className="mt-1 text-base font-semibold tabular text-slate-100">
              {paperStats.expectancyUsdt !== null ? `$${formatNumber(paperStats.expectancyUsdt, 2)}` : 'Not Available'}
            </div>
            {paperStats.expectancyR !== null && (
              <div className="text-[10px] text-slate-500 tabular">{formatNumber(paperStats.expectancyR, 2)}R</div>
            )}
          </div>
          <div className="p-3 bg-[#080E1A] border border-[#1A2844] rounded">
            <div className="text-slate-400">Max Drawdown</div>
            <div className="mt-1 text-base font-semibold tabular text-rose-400">
              {paperStats.closedCount > 0 ? `$${formatNumber(paperStats.maxDdUsdt, 2)}` : 'Not Available'}
            </div>
            {paperStats.closedCount > 0 && (
              <div className="text-[10px] text-slate-500 tabular">{formatNumber(paperStats.maxDdPct, 2)}%</div>
            )}
          </div>
        </div>

        {renderPaperCurve(paperStats.curve)}

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 text-xs">
          {[
            { title: 'Paper Performance by Exchange', rows: paperStats.byExchange },
            { title: 'Paper Performance by Timeframe', rows: paperStats.byTimeframe },
            { title: 'Paper Performance by Strategy Tag', rows: paperStats.byStrategy },
          ].map((blk) => (
            <div key={blk.title} className="bg-[#080E1A] border border-[#1A2844] rounded p-3">
              <div className="font-medium text-slate-200 mb-2">{blk.title}</div>
              {blk.rows.length === 0 ? (
                <div className="text-slate-500">No closed paper trades yet.</div>
              ) : (
                <div className="space-y-2 tabular">
                  {blk.rows.map((row) => (
                    <div key={row.key} className="border-b border-[#15223D] pb-1.5 last:border-b-0 last:pb-0">
                      <div className="flex justify-between text-slate-200 font-medium">
                        <span>{row.key}</span>
                        <span className={row.netPnl >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                          {row.netPnl >= 0 ? '+' : ''}${formatNumber(row.netPnl, 2)}
                        </span>
                      </div>
                      <div className="flex justify-between text-[11px] text-slate-400">
                        <span>
                          {row.trades} tr ({row.wins}W/{row.losses}L · {row.winRatePct.toFixed(0)}%)
                        </span>
                        <span>
                          PF {row.profitFactor !== null ? formatNumber(row.profitFactor, 2) : 'N/A'} · Exp $
                          {formatNumber(row.expectancy, 2)}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      </section>

      {/* ============================================================
          SECTION C: HISTORICAL BACKTESTING PERFORMANCE (SEGREGATED)
          ============================================================ */}
      <section className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1A2844] pb-2">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">
              C. Historical Backtesting Performance ({backtestStats.completedCount} Completed Runs)
            </h2>
            <p className="text-[11px] text-slate-400">
              Isolated historical simulations run on persisted OHLCV datasets. Never blended with paper trading or live scanner counts.
            </p>
          </div>
          <StatusBadge label="HISTORICAL SIMULATION ONLY" tone="neutral" />
        </div>

        {!backtestStats.latest ? (
          <div className="text-xs text-slate-400">
            No completed historical backtest stored yet. Sync a historical dataset and run a test in the Backtesting module.
          </div>
        ) : (
          <>
            <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3 text-xs">
              <div className="p-3 bg-[#080E1A] border border-[#1A2844] rounded">
                <div className="text-slate-400">Latest Backtest</div>
                <div className="mt-1 font-semibold text-slate-100">
                  {backtestStats.latest.config.exchange.toUpperCase()} {backtestStats.latest.config.exchangeSymbol} (
                  {backtestStats.latest.config.timeframe})
                </div>
                <div className="text-[10px] text-slate-500">{backtestStats.latest.config.mode}</div>
              </div>
              <div className="p-3 bg-[#080E1A] border border-[#1A2844] rounded">
                <div className="text-slate-400">Simulated Trades</div>
                <div className="mt-1 text-lg font-semibold tabular text-slate-100">
                  {backtestStats.latest.overall.tradeCount}
                </div>
              </div>
              <div className="p-3 bg-[#080E1A] border border-[#1A2844] rounded">
                <div className="text-slate-400">Net Return</div>
                <div
                  className={`mt-1 text-lg font-semibold tabular ${
                    backtestStats.latest.overall.totalNetReturnPct >= 0 ? 'text-emerald-400' : 'text-rose-400'
                  }`}
                >
                  {formatPct(backtestStats.latest.overall.totalNetReturnPct)}
                </div>
              </div>
              <div className="p-3 bg-[#080E1A] border border-[#1A2844] rounded">
                <div className="text-slate-400">Profit Factor</div>
                <div className="mt-1 text-lg font-semibold tabular text-slate-100">
                  {backtestStats.latest.overall.profitFactor !== null
                    ? formatNumber(backtestStats.latest.overall.profitFactor, 2)
                    : 'N/A'}
                </div>
              </div>
              <div className="p-3 bg-[#080E1A] border border-[#1A2844] rounded">
                <div className="text-slate-400">Expectancy</div>
                <div className="mt-1 text-lg font-semibold tabular text-slate-100">
                  {backtestStats.latest.overall.expectancyUsdt !== null
                    ? `$${formatNumber(backtestStats.latest.overall.expectancyUsdt, 2)}`
                    : 'N/A'}
                </div>
              </div>
              <div className="p-3 bg-[#080E1A] border border-[#1A2844] rounded">
                <div className="text-slate-400">Max Drawdown</div>
                <div className="mt-1 text-lg font-semibold tabular text-rose-400">
                  {formatNumber(backtestStats.latest.overall.maxDrawdownPct, 2)}%
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs">
              {[
                { title: 'Backtest Performance by Exchange', rows: backtestStats.byExchange },
                { title: 'Backtest Performance by Timeframe', rows: backtestStats.byTimeframe },
              ].map((blk) => (
                <div key={blk.title} className="bg-[#080E1A] border border-[#1A2844] rounded p-3">
                  <div className="font-medium text-slate-200 mb-2">{blk.title}</div>
                  {blk.rows.length === 0 ? (
                    <div className="text-slate-500">No completed backtests yet.</div>
                  ) : (
                    <div className="space-y-2 tabular">
                      {blk.rows.map((row) => (
                        <div key={row.key} className="border-b border-[#15223D] pb-1.5 last:border-b-0 last:pb-0">
                          <div className="flex justify-between text-slate-200 font-medium">
                            <span>
                              {row.key} ({row.runs} run{row.runs === 1 ? '' : 's'} · {row.totalTrades} tr)
                            </span>
                            <span className={row.avgNetReturnPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                              Avg {formatPct(row.avgNetReturnPct)}
                            </span>
                          </div>
                          <div className="flex justify-between text-[11px] text-slate-400">
                            <span>Avg Max DD: {formatNumber(row.avgMaxDdPct, 2)}%</span>
                            <span>
                              PF {row.avgProfitFactor !== null ? formatNumber(row.avgProfitFactor, 2) : 'N/A'} · Exp{' '}
                              {row.avgExpectancyUsdt !== null ? `$${formatNumber(row.avgExpectancyUsdt, 2)}` : 'N/A'}
                            </span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </>
        )}
      </section>

      {/* ============================================================
          SECTION D: AUTOMATED RESEARCH SIGNAL LIFECYCLE PERFORMANCE
          ============================================================ */}
      <AutomatedSignalPerformancePanel apiBaseUrl={apiBaseUrl} />
    </div>
  );
};

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CandlestickChart,
  ChevronDown,
  ChevronRight,
  RefreshCw,
  Search,
  ShieldCheck,
} from 'lucide-react';
import { SignalReplayDrawer } from '../components/SignalReplayDrawer.tsx';
import { useAppState } from '../context/AppContext.tsx';
import { useFirebaseAuth } from '../context/FirebaseAuthContext.tsx';
import type {
  ExchangeId,
  PrimaryTimeframe,
  SignalAuditOutcomeBucket,
  SignalAuditRecord,
  SignalLossCauseLabel,
  SignalPerformanceGroupRow,
  SignalQualityAuditReport,
  SlFailureAnalysisReport,
  UserSettings,
} from '../types/market.ts';
import { api } from '../utils/api.ts';
import { formatPrice, formatTimestamp } from '../utils/format.ts';

interface SignalAuditPageProps {
  settings: UserSettings;
  onInspectSignalCenter?: (signalId: string) => void;
}

const LOSS_CAUSE_LABELS: Record<SignalLossCauseLabel, string> = {
  HIGHER_TIMEFRAME_CONFLICT: 'HTF Conflict',
  REGIME_TRANSITION: 'Regime Transition',
  LATE_ENTRY: 'Late Entry',
  FAILED_BREAKOUT: 'Failed Breakout',
  FAILED_RETEST: 'Failed Retest',
  LIQUIDITY_REVERSAL: 'Liquidity Reversal',
  HIGH_VOLATILITY: 'High Volatility',
  POOR_LIQUIDITY: 'Poor Liquidity',
  EXCESSIVE_SLIPPAGE: 'Excessive Slippage',
  ADVERSE_FUNDING: 'Adverse Funding',
  STRUCTURAL_INVALIDATION: 'Structural Invalidation',
  UNCLASSIFIED: 'Unclassified (Insufficient Evidence)',
};

function causeTextTone(cause: SignalLossCauseLabel): string {
  switch (cause) {
    case 'HIGHER_TIMEFRAME_CONFLICT':
    case 'STRUCTURAL_INVALIDATION':
      return 'text-rose-300';
    case 'LATE_ENTRY':
    case 'EXCESSIVE_SLIPPAGE':
    case 'ADVERSE_FUNDING':
      return 'text-amber-300';
    case 'FAILED_BREAKOUT':
    case 'FAILED_RETEST':
    case 'LIQUIDITY_REVERSAL':
      return 'text-orange-300';
    case 'HIGH_VOLATILITY':
    case 'POOR_LIQUIDITY':
    case 'REGIME_TRANSITION':
      return 'text-sky-300';
    case 'UNCLASSIFIED':
    default:
      return 'text-slate-400';
  }
}

function outcomeTextTone(bucket: SignalAuditRecord['outcomeBucket']): string {
  if (bucket === 'WINNING_TARGETS') return 'text-emerald-300';
  if (bucket === 'STOP_LOSS') return 'text-rose-300';
  if (bucket === 'INVALIDATED') return 'text-orange-300';
  if (bucket === 'EXPIRED') return 'text-slate-400';
  if (bucket === 'AMBIGUOUS') return 'text-amber-300';
  return 'text-teal-300';
}

function fmtPct(v: number | null, decimals = 1): string {
  if (v === null || !Number.isFinite(v)) return '—';
  return `${v.toFixed(decimals)}%`;
}

function fmtR(v: number | null, showPlus = false): string {
  if (v === null || !Number.isFinite(v)) return '—';
  const sign = showPlus && v > 0 ? '+' : '';
  return `${sign}${v.toFixed(2)}R`;
}

function fmtBps(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '—';
  return `${v.toFixed(2)} bps`;
}

function formatRegimeShort(v: string): string {
  if (v === 'UNAVAILABLE' || v === 'UNCLASSIFIED') return 'UNAVAILABLE';
  return v
    .replace('STRONG_', '')
    .replace('_TREND', '')
    .replace('_UNCERTAIN', '')
    .replace('_RANGE', '');
}

const BreakdownTable: React.FC<{
  title: string;
  rows: SignalPerformanceGroupRow[];
  emptyMessage: string;
}> = ({ title, rows, emptyMessage }) => (
  <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4">
    <div className="flex items-center justify-between gap-2 pb-3 border-b border-[#1A2844]">
      <h3 className="text-sm font-semibold text-slate-100">{title}</h3>
      <span className="text-xs font-mono tabular-nums text-slate-400">{rows.length} groups</span>
    </div>
    {rows.length === 0 ? (
      <p className="text-xs text-slate-500 pt-3">{emptyMessage}</p>
    ) : (
      <div className="overflow-x-auto pt-2">
        <table className="w-full text-left border-collapse text-xs">
          <thead>
            <tr className="border-b border-[#1A2844] text-slate-400">
              <th className="py-2 pr-3 font-medium">Segment</th>
              <th className="py-2 px-2 font-medium text-right">Signals</th>
              <th className="py-2 px-2 font-medium text-right">Trig</th>
              <th className="py-2 px-2 font-medium text-right">Wins</th>
              <th className="py-2 px-2 font-medium text-right">SL</th>
              <th className="py-2 px-2 font-medium text-right">Inv/Exp</th>
              <th className="py-2 px-2 font-medium text-right">Win Rate</th>
              <th className="py-2 px-2 font-medium text-right">Avg R</th>
              <th className="py-2 pl-2 font-medium text-right">MAE / MFE</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#152238] font-mono tabular-nums">
            {rows.map((row) => {
              const wins =
                row.target3Count + row.target2PartialStopCount + row.target1PartialStopCount;
              const nonDec = row.invalidatedCount + row.expiredCount + row.ambiguousCount;
              return (
                <tr key={row.key} className="hover:bg-[#101C33]">
                  <td className="py-2 pr-3 font-sans text-slate-200 font-medium whitespace-nowrap">
                    {row.key}
                  </td>
                  <td className="py-2 px-2 text-right text-slate-200">{row.totalPublished}</td>
                  <td className="py-2 px-2 text-right text-slate-300">{row.triggeredCount}</td>
                  <td className="py-2 px-2 text-right text-emerald-300">{wins}</td>
                  <td className="py-2 px-2 text-right text-rose-300">{row.pureStopLossCount}</td>
                  <td className="py-2 px-2 text-right text-slate-400">{nonDec}</td>
                  <td className="py-2 px-2 text-right text-slate-200">
                    {fmtPct(row.targetReachedBeforeStopPct)}
                  </td>
                  <td
                    className={`py-2 px-2 text-right font-semibold ${
                      row.avgConservativeR === null
                        ? 'text-slate-500'
                        : row.avgConservativeR >= 0
                          ? 'text-emerald-300'
                          : 'text-rose-300'
                    }`}
                  >
                    {fmtR(row.avgConservativeR, true)}
                  </td>
                  <td className="py-2 pl-2 text-right text-slate-400 whitespace-nowrap">
                    {fmtR(row.avgMaeR)} / {fmtR(row.avgMfeR)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    )}
  </div>
);

export const SignalAuditPage: React.FC<SignalAuditPageProps> = ({
  settings,
  onInspectSignalCenter,
}) => {
  const { signalPushVersion } = useAppState();
  const { user, authReady } = useFirebaseAuth();

  const [report, setReport] = useState<SignalQualityAuditReport | null>(null);
  const [slReport, setSlReport] = useState<SlFailureAnalysisReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [outcomeBucket, setOutcomeBucket] = useState<SignalAuditOutcomeBucket>('ALL');
  const [lossCauseFilter, setLossCauseFilter] = useState<SignalLossCauseLabel | ''>('');
  const [exchangeFilter, setExchangeFilter] = useState<ExchangeId | ''>('');
  const [timeframeFilter, setTimeframeFilter] = useState<PrimaryTimeframe | ''>('');
  const [directionFilter, setDirectionFilter] = useState<'LONG' | 'SHORT' | ''>('');
  const [searchInput, setSearchInput] = useState('');
  const [expandedSignalId, setExpandedSignalId] = useState<string | null>(null);
  const [replaySignalId, setReplaySignalId] = useState<string | null>(null);
  const [activeSegTab, setActiveSegTab] = useState<'ALL' | 'REGIME' | 'EXCHANGE' | 'TIMEFRAME' | 'STRATEGY'>('ALL');

  const fetchAudit = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await api.getSignalQualityAudit(settings.apiBaseUrl, {
        outcomeBucket,
        lossCause: lossCauseFilter || undefined,
        exchange: exchangeFilter || undefined,
        timeframe: timeframeFilter || undefined,
        direction: directionFilter || undefined,
        search: searchInput.trim() || undefined,
      });
      setReport(data);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Unable to load historical signal audit');
    } finally {
      setLoading(false);
    }
  }, [
    settings.apiBaseUrl,
    outcomeBucket,
    lossCauseFilter,
    exchangeFilter,
    timeframeFilter,
    directionFilter,
    searchInput,
  ]);

  useEffect(() => {
    void fetchAudit();
  }, [fetchAudit, signalPushVersion]);

  useEffect(() => {
    if (!authReady || !user) {
      setSlReport(null);
      return;
    }
    let cancelled = false;
    api
      .getSlFailureAnalysis(settings.apiBaseUrl)
      .then((res) => {
        if (!cancelled) setSlReport(res);
      })
      .catch(() => {
        if (!cancelled) setSlReport(null);
      });
    return () => {
      cancelled = true;
    };
  }, [authReady, user, settings.apiBaseUrl, signalPushVersion]);

  const bucketTabs = useMemo(
    () => [
      { id: 'ALL' as const, label: 'All Published', count: report?.counts.totalPublished ?? 0 },
      {
        id: 'WINNING_TARGETS' as const,
        label: 'Winning / Targets',
        count: report?.counts.winningResolvedTargets ?? 0,
      },
      { id: 'STOP_LOSS' as const, label: 'Stop-Loss', count: report?.counts.stopLossOutcomes ?? 0 },
      {
        id: 'INVALIDATED' as const,
        label: 'Invalidated',
        count: report?.counts.invalidatedSignals ?? 0,
      },
      { id: 'EXPIRED' as const, label: 'Expired', count: report?.counts.expiredSignals ?? 0 },
      { id: 'AMBIGUOUS' as const, label: 'Ambiguous', count: report?.counts.ambiguousSignals ?? 0 },
    ],
    [report]
  );

  const activeCauses = useMemo(
    () => report?.lossCauseBreakdown.filter((r) => r.count > 0) ?? [],
    [report]
  );

  const resetFilters = () => {
    setOutcomeBucket('ALL');
    setLossCauseFilter('');
    setExchangeFilter('');
    setTimeframeFilter('');
    setDirectionFilter('');
    setSearchInput('');
  };

  return (
    <div className="space-y-5">
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 pb-3 border-b border-[#1A2844]">
        <div>
          <h1 className="text-lg font-semibold text-slate-100">
            Historical Signal Quality Audit &amp; Loss Prevention
          </h1>
          <p className="text-xs text-slate-400 mt-0.5">
            Evidence-based root-cause diagnostics on real published signals · Isolated out-of-sample validation cohort · Research-only
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={resetFilters}
            className="px-3 py-1.5 text-xs font-medium bg-[#132038] hover:bg-[#1C2E52] border border-[#243656] text-slate-200 rounded transition-colors cursor-pointer"
          >
            Reset Filters
          </button>
          <button
            type="button"
            onClick={() => void fetchAudit()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold bg-teal-600 hover:bg-teal-500 disabled:opacity-50 text-slate-950 rounded transition-colors cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>{loading ? 'Auditing...' : 'Refresh Audit'}</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="bg-rose-950/40 border border-rose-500/40 rounded px-4 py-3 text-xs text-rose-200 flex items-center justify-between gap-3">
          <span>{error}</span>
          <button
            type="button"
            onClick={() => void fetchAudit()}
            className="px-2.5 py-1 bg-rose-900/60 hover:bg-rose-800/70 border border-rose-500/40 rounded text-xs cursor-pointer shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {/* KPI Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
        <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3.5">
          <div className="text-[11px] text-slate-400">Audited Signals</div>
          <div className="text-xl font-bold font-mono tabular-nums text-slate-100 mt-1">
            {report ? report.counts.totalPublished : '—'}
          </div>
          <div className="text-[11px] text-slate-500 mt-1 font-mono tabular-nums">
            {report ? `${report.counts.triggeredSignals} triggered` : 'Loading...'}
          </div>
        </div>

        <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3.5">
          <div className="text-[11px] text-slate-400">Decisive Win Rate</div>
          <div className="text-xl font-bold font-mono tabular-nums text-emerald-300 mt-1">
            {report ? fmtPct(report.summary.decisiveWinRatePct) : '—'}
          </div>
          <div className="text-[11px] text-slate-400 mt-1 font-mono tabular-nums">
            {report
              ? `${report.counts.winningResolvedTargets} win · ${report.counts.stopLossOutcomes} SL`
              : '—'}
          </div>
        </div>

        <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3.5">
          <div className="text-[11px] text-slate-400">Conservative Expectancy</div>
          <div
            className={`text-xl font-bold font-mono tabular-nums mt-1 ${
              report?.summary.avgRealizedR === null || report?.summary.avgRealizedR === undefined
                ? 'text-slate-300'
                : report.summary.avgRealizedR >= 0
                  ? 'text-emerald-300'
                  : 'text-rose-300'
            }`}
          >
            {report ? fmtR(report.summary.avgRealizedR, true) : '—'}
          </div>
          <div className="text-[11px] text-slate-400 mt-1 font-mono tabular-nums">
            Total {report ? fmtR(report.summary.totalRealizedR, true) : '—'} · Plan{' '}
            {report?.summary.avgPlannedRR !== null && report?.summary.avgPlannedRR !== undefined
              ? `1:${report.summary.avgPlannedRR.toFixed(2)}`
              : '—'}
          </div>
        </div>

        <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3.5">
          <div className="text-[11px] text-slate-400">Mean MAE / MFE</div>
          <div className="text-xl font-bold font-mono tabular-nums text-slate-100 mt-1">
            {report ? fmtR(report.summary.avgMaeR) : '—'}
            <span className="text-slate-500 mx-1">/</span>
            <span className="text-teal-300">{report ? fmtR(report.summary.avgMfeR) : '—'}</span>
          </div>
          <div className="text-[11px] text-slate-500 mt-1">Triggered risk-unit excursions</div>
        </div>

        <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3.5">
          <div className="text-[11px] text-slate-400">Mean Execution Cost</div>
          <div className="text-base font-bold font-mono tabular-nums text-slate-100 mt-1">
            {report ? fmtBps(report.summary.avgSpreadBps) : '—'}
          </div>
          <div className="text-[11px] text-slate-400 mt-1 font-mono tabular-nums">
            Slip {report ? fmtBps(report.summary.avgSlippageBps) : '—'} · Fund{' '}
            {report ? fmtBps(report.summary.avgFundingBps) : '—'}
          </div>
        </div>

        <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3.5">
          <div className="text-[11px] text-slate-400">Unclassified Losses</div>
          <div className="text-xl font-bold font-mono tabular-nums text-amber-300 mt-1">
            {report ? fmtPct(report.summary.unclassifiedLossRatePct) : '—'}
          </div>
          <div className="text-[11px] text-slate-500 mt-1">
            Legacy signals w/o inferred guesses
          </div>
        </div>
      </div>

      {/* Outcome Tabs & Filter Controls */}
      <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3.5 space-y-3">
        <div className="flex flex-wrap items-center gap-1.5 border-b border-[#1A2844] pb-3">
          {bucketTabs.map((tab) => {
            const active = outcomeBucket === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setOutcomeBucket(tab.id)}
                className={`px-3 py-1.5 text-xs font-medium rounded border transition-colors cursor-pointer whitespace-nowrap ${
                  active
                    ? 'bg-teal-500/15 border-teal-500/45 text-teal-200'
                    : 'bg-[#080E1A] border-[#1E2E4A] text-slate-400 hover:text-slate-200 hover:border-[#2B4166]'
                }`}
              >
                <span>{tab.label}</span>
                <span className="ml-1.5 font-mono tabular-nums text-[11px] opacity-80">
                  ({tab.count})
                </span>
              </button>
            );
          })}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5">
          <label className="relative block">
            <span className="sr-only">Search signal ID, symbol, or BOS/CHOCH state</span>
            <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search asset, ID, BOS/CHOCH..."
              className="w-full bg-[#080E1A] border border-[#1E2E4A] focus:border-teal-500/60 rounded pl-8 pr-2.5 py-1.5 text-xs text-slate-100 placeholder-slate-500 outline-none"
            />
          </label>

          <select
            aria-label="Filter by loss cause"
            value={lossCauseFilter}
            onChange={(e) => setLossCauseFilter(e.target.value as SignalLossCauseLabel | '')}
            className="bg-[#080E1A] border border-[#1E2E4A] rounded px-2.5 py-1.5 text-xs text-slate-200 outline-none cursor-pointer"
          >
            <option value="">All Loss Causes</option>
            {Object.entries(LOSS_CAUSE_LABELS).map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter by exchange"
            value={exchangeFilter}
            onChange={(e) => setExchangeFilter(e.target.value as ExchangeId | '')}
            className="bg-[#080E1A] border border-[#1E2E4A] rounded px-2.5 py-1.5 text-xs text-slate-200 outline-none cursor-pointer"
          >
            <option value="">All Exchanges</option>
            <option value="binance">Binance</option>
            <option value="bybit">Bybit</option>
            <option value="bitget">Bitget</option>
            <option value="okx">OKX</option>
          </select>

          <select
            aria-label="Filter by timeframe"
            value={timeframeFilter}
            onChange={(e) => setTimeframeFilter(e.target.value as PrimaryTimeframe | '')}
            className="bg-[#080E1A] border border-[#1E2E4A] rounded px-2.5 py-1.5 text-xs text-slate-200 outline-none cursor-pointer"
          >
            <option value="">All Timeframes</option>
            <option value="5m">5m</option>
            <option value="15m">15m</option>
            <option value="1h">1h</option>
            <option value="4h">4h</option>
            <option value="1d">1d</option>
          </select>

          <select
            aria-label="Filter by direction"
            value={directionFilter}
            onChange={(e) => setDirectionFilter(e.target.value as 'LONG' | 'SHORT' | '')}
            className="bg-[#080E1A] border border-[#1E2E4A] rounded px-2.5 py-1.5 text-xs text-slate-200 outline-none cursor-pointer"
          >
            <option value="">All Directions</option>
            <option value="LONG">LONG</option>
            <option value="SHORT">SHORT</option>
          </select>
        </div>
      </div>

      {/* Loss Cause Breakdown & Validation Dataset Isolation */}
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
        <div className="xl:col-span-2 bg-[#0C1425] border border-[#1E2E4A] rounded p-4">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#1A2844]">
            <div>
              <h2 className="text-sm font-semibold text-slate-100">
                Evidence-Based Loss Cause Attribution (Multi-Label)
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                Click any cause row to filter the signal ledger · Causes are never inferred from Stop-Loss alone
              </p>
            </div>
            <span className="text-xs font-mono tabular-nums text-slate-400">
              {activeCauses.length} active causes
            </span>
          </div>

          <div className="overflow-x-auto pt-2">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-[#1A2844] text-slate-400">
                  <th className="py-2 pr-3 font-medium">Cause Label</th>
                  <th className="py-2 px-2 font-medium text-right">Count</th>
                  <th className="py-2 px-2 font-medium text-right">Share</th>
                  <th className="py-2 px-2 font-medium text-right">Avg MAE / MFE</th>
                  <th className="py-2 px-2 font-medium">Assets</th>
                  <th className="py-2 pl-2 font-medium">Evidence Rule</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#152238]">
                {(report?.lossCauseBreakdown ?? []).map((row) => {
                  const selected = lossCauseFilter === row.cause;
                  return (
                    <tr
                      key={row.cause}
                      onClick={() =>
                        setLossCauseFilter((prev) => (prev === row.cause ? '' : row.cause))
                      }
                      className={`cursor-pointer transition-colors ${
                        selected
                          ? 'bg-teal-500/12'
                          : row.count > 0
                            ? 'hover:bg-[#101C33]'
                            : 'opacity-55 hover:bg-[#101C33]'
                      }`}
                    >
                      <td className={`py-2 pr-3 font-medium whitespace-nowrap ${causeTextTone(row.cause)}`}>
                        {LOSS_CAUSE_LABELS[row.cause]}
                      </td>
                      <td className="py-2 px-2 text-right font-mono tabular-nums text-slate-100">
                        {row.count}
                      </td>
                      <td className="py-2 px-2 text-right font-mono tabular-nums text-slate-300">
                        {fmtPct(row.pctOfAuditedLosses)}
                      </td>
                      <td className="py-2 px-2 text-right font-mono tabular-nums text-slate-300 whitespace-nowrap">
                        {fmtR(row.avgMaeR)} / {fmtR(row.avgMfeR)}
                      </td>
                      <td className="py-2 px-2 font-mono text-slate-300 whitespace-nowrap">
                        {row.exampleAssets.length > 0 ? row.exampleAssets.join(', ') : '—'}
                      </td>
                      <td className="py-2 pl-2 text-slate-400 leading-snug max-w-[340px]">
                        {row.evidenceCriteria}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>

        {/* Out-of-Sample Dataset Validation & Methodology */}
        <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 flex flex-col justify-between gap-4">
          <div className="space-y-3">
            <div className="flex items-center gap-2 pb-2.5 border-b border-[#1A2844]">
              <ShieldCheck className="w-4 h-4 text-teal-400 shrink-0" />
              <h2 className="text-sm font-semibold text-slate-100">
                Validation Dataset Integrity
              </h2>
            </div>

            <dl className="space-y-2 text-xs">
              <div className="flex items-center justify-between gap-2">
                <dt className="text-slate-400">Validation Mode</dt>
                <dd className="font-mono text-teal-300 text-right">
                  {report?.datasetValidation.splitMode ?? 'ISOLATED_LIVE_PUBLISHED_COHORT'}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt className="text-slate-400">Shared In-Sample Tuning</dt>
                <dd className="font-mono text-emerald-300">BLOCKED (STRICT)</dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt className="text-slate-400">Validation Observations</dt>
                <dd className="font-mono tabular-nums text-slate-100">
                  {report?.datasetValidation.validationSignalCount ?? 0} /{' '}
                  {report?.datasetValidation.totalInputSignals ?? 0}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt className="text-slate-400">Optimization IDs Excluded</dt>
                <dd className="font-mono tabular-nums text-slate-200">
                  {report?.datasetValidation.optimizationExcludedCount ?? 0}
                </dd>
              </div>
            </dl>

            <p className="text-xs text-slate-400 leading-relaxed pt-2 border-t border-[#152238]">
              {report?.datasetValidation.notes ??
                'Forward-published signals remain isolated from historical optimization runs.'}
            </p>
          </div>

          <div className="pt-3 border-t border-[#1A2844] text-[11px] text-slate-400 leading-relaxed space-y-1.5">
            <div className="font-medium text-slate-300">Methodology Guardrails</div>
            <p>
              {report?.methodologyNote ??
                'Loss causes require explicit microstructure, structural, or multi-timeframe evidence. Legacy pre-Phase-1/2 records without failure telemetry remain UNCLASSIFIED.'}
            </p>
          </div>
        </div>
      </div>

      {/* Dedicated Stop-Loss Failure Attribution (Authenticated) */}
      {slReport && (
        <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-[#1A2844]">
            <div>
              <h2 className="text-sm font-semibold text-slate-100">
                Stop-Loss Failure Attribution (8 Categories)
              </h2>
              <p className="text-[11px] text-slate-400 mt-0.5">
                Auto-widen stops disabled · Any stop adjustment requires positive out-of-sample expectancy with identical monetary risk caps
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-3 text-xs font-mono tabular-nums">
              <span className="text-slate-300">
                Stop-Out Rate:{' '}
                <strong className="text-rose-300">
                  {slReport.stopOutFrequencyPct !== null ? `${slReport.stopOutFrequencyPct.toFixed(1)}%` : '—'}
                </strong>
              </span>
              <span className="text-slate-300">
                Avg Stop:{' '}
                <strong className="text-teal-300">
                  {slReport.avgStopDistanceAtr !== null ? `${slReport.avgStopDistanceAtr.toFixed(2)} ATR` : '—'}
                </strong>
              </span>
              <span className="text-slate-300">
                Net Exp:{' '}
                <strong
                  className={
                    slReport.netExpectancyR === null
                      ? 'text-slate-400'
                      : slReport.netExpectancyR >= 0
                        ? 'text-emerald-300'
                        : 'text-rose-300'
                  }
                >
                  {fmtR(slReport.netExpectancyR, true)}
                </strong>
              </span>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 text-xs">
            {slReport.categories.map((cat) => (
              <div key={cat.category} className="bg-[#080E1A] border border-[#1A2844] rounded p-2.5 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[11px] text-slate-200 truncate" title={cat.category}>
                    {cat.category}
                  </span>
                  <span className={`font-mono font-semibold tabular-nums ${cat.count > 0 ? 'text-rose-300' : 'text-slate-500'}`}>
                    {cat.count}
                  </span>
                </div>
                <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-400">
                  <span>{cat.shareOfLossesPct !== null ? `${cat.shareOfLossesPct.toFixed(1)}% share` : '—'}</span>
                  <span>
                    {cat.avgStopDistanceAtr !== null ? `${cat.avgStopDistanceAtr.toFixed(2)} ATR` : 'ATR —'}
                  </span>
                </div>
              </div>
            ))}
          </div>

          {slReport.recommendations.length > 0 && (
            <div className="pt-2 border-t border-[#152238] space-y-1 text-[11px] text-slate-300">
              {slReport.recommendations.map((rec) => (
                <div key={rec} className="leading-relaxed">• {rec}</div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Validation Performance Segmentation */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-slate-100">
            Validation Performance by Regime, Exchange, Timeframe &amp; Strategy
          </h2>
          <div className="flex flex-wrap items-center gap-1">
            {(['ALL', 'REGIME', 'EXCHANGE', 'TIMEFRAME', 'STRATEGY'] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                onClick={() => setActiveSegTab(tab)}
                className={`px-2.5 py-1 text-[11px] font-medium rounded border cursor-pointer transition-colors ${
                  activeSegTab === tab
                    ? 'bg-teal-500/15 border-teal-500/45 text-teal-200'
                    : 'bg-[#0C1425] border-[#1E2E4A] text-slate-400 hover:text-slate-200'
                }`}
              >
                {tab === 'ALL' ? 'All Views' : tab.charAt(0) + tab.slice(1).toLowerCase()}
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {(activeSegTab === 'ALL' || activeSegTab === 'REGIME') && (
            <BreakdownTable
              title="Performance by Market Regime"
              rows={report?.byRegime ?? []}
              emptyMessage="No published signals in current validation filter."
            />
          )}
          {(activeSegTab === 'ALL' || activeSegTab === 'EXCHANGE') && (
            <BreakdownTable
              title="Performance by Exchange"
              rows={report?.byExchange ?? []}
              emptyMessage="No exchange records in current validation filter."
            />
          )}
          {(activeSegTab === 'ALL' || activeSegTab === 'TIMEFRAME') && (
            <BreakdownTable
              title="Performance by Timeframe"
              rows={report?.byTimeframe ?? []}
              emptyMessage="No timeframe records in current validation filter."
            />
          )}
          {(activeSegTab === 'ALL' || activeSegTab === 'STRATEGY') && (
            <BreakdownTable
              title="Performance by Strategy"
              rows={report?.byStrategy ?? []}
              emptyMessage="No strategy records in current validation filter."
            />
          )}
        </div>
      </div>

      {/* Forensic Ledger Table */}
      <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-[#1A2844]">
          <div>
            <h2 className="text-sm font-semibold text-slate-100">
              Published Signal Forensic Ledger
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Click any row to inspect all 21 audit telemetry fields &amp; causal evidence, or launch the interactive candlestick Replay
            </p>
          </div>
          <span className="text-xs font-mono tabular-nums text-slate-400">
            Showing {report?.records.length ?? 0} of {report?.counts.totalPublished ?? 0}
          </span>
        </div>

        {loading && !report ? (
          <div className="py-10 text-center text-xs text-slate-400">
            Loading persisted signal records for forensic audit...
          </div>
        ) : (report?.records.length ?? 0) === 0 ? (
          <div className="py-10 text-center text-xs text-slate-400">
            No published research signals match the current outcome or attribution filters.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-[#1A2844] text-slate-400">
                  <th className="py-2 pr-2 font-medium w-6" />
                  <th className="py-2 pr-3 font-medium">Asset / Venue</th>
                  <th className="py-2 px-2 font-medium">Generated</th>
                  <th className="py-2 px-2 font-medium">Regime (15m / 1h / 4h) · MTF</th>
                  <th className="py-2 px-2 font-medium">BOS/CHOCH · Sweep</th>
                  <th className="py-2 px-2 font-medium text-right">Entry / SL / R:R</th>
                  <th className="py-2 px-2 font-medium text-right">Spd / Slip / Fund</th>
                  <th className="py-2 px-2 font-medium text-right">Outcome · MAE/MFE</th>
                  <th className="py-2 px-2 font-medium">Loss Causes</th>
                  <th className="py-2 pl-2 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#152238]">
                {(report?.records ?? []).map((rec) => {
                  const isExpanded = expandedSignalId === rec.signalId;
                  return (
                    <React.Fragment key={rec.signalId}>
                      <tr
                        onClick={() =>
                          setExpandedSignalId((prev) =>
                            prev === rec.signalId ? null : rec.signalId
                          )
                        }
                        className={`cursor-pointer transition-colors ${
                          isExpanded ? 'bg-[#111E36]' : 'hover:bg-[#101C33]'
                        }`}
                      >
                        <td className="py-2.5 pr-2 text-slate-400 align-top">
                          {isExpanded ? (
                            <ChevronDown className="w-3.5 h-3.5" />
                          ) : (
                            <ChevronRight className="w-3.5 h-3.5" />
                          )}
                        </td>

                        <td className="py-2.5 pr-3 align-top whitespace-nowrap">
                          <div className="flex items-center gap-1.5">
                            <span className="font-semibold text-slate-100">
                              {rec.canonicalAssetId}
                            </span>
                            <span
                              className={`font-mono font-semibold ${
                                rec.direction === 'LONG' ? 'text-emerald-300' : 'text-rose-300'
                              }`}
                            >
                              {rec.direction}
                            </span>
                            <span className="text-slate-400 font-mono">{rec.primaryTimeframe}</span>
                          </div>
                          <div className="text-[11px] text-slate-400 font-mono mt-0.5">
                            {rec.exchange.toUpperCase()} · {rec.symbol}
                          </div>
                        </td>

                        <td className="py-2.5 px-2 align-top font-mono tabular-nums text-slate-300 whitespace-nowrap">
                          <div>{formatTimestamp(rec.generationTimestamp, settings.timezone)}</div>
                          <div className="text-[11px] text-slate-500 mt-0.5">
                            {rec.entryTriggerStatus}
                          </div>
                        </td>

                        <td className="py-2.5 px-2 align-top font-mono whitespace-nowrap">
                          <div className="text-slate-300">
                            {formatRegimeShort(rec.regime15m)} / {formatRegimeShort(rec.regime1h)} /{' '}
                            {formatRegimeShort(rec.regime4h)}
                          </div>
                          <div className="text-[11px] text-slate-400 mt-0.5">
                            MTF: {rec.mtfAlignment} · Ver: {rec.verificationResult === 'PASS' ? 'PASS' : 'LEGACY'}
                          </div>
                        </td>

                        <td className="py-2.5 px-2 align-top font-mono whitespace-nowrap">
                          <div className="text-slate-200">{rec.bosChochState}</div>
                          <div className="text-[11px] text-slate-400 mt-0.5">
                            Sweep: {rec.liquiditySweepStatus}
                          </div>
                        </td>

                        <td className="py-2.5 px-2 align-top text-right font-mono tabular-nums whitespace-nowrap">
                          <div className="text-slate-200">
                            {formatPrice(rec.entryZone.referenceEntry)} · SL{' '}
                            {formatPrice(rec.stopLoss)}
                          </div>
                          <div className="text-[11px] text-slate-400 mt-0.5">
                            Plan 1:{rec.plannedRiskReward.toFixed(2)} · Dev{' '}
                            {rec.plannedEntryDeviationPct !== null
                              ? `${rec.plannedEntryDeviationPct.toFixed(2)}%`
                              : '—'}
                          </div>
                        </td>

                        <td className="py-2.5 px-2 align-top text-right font-mono tabular-nums whitespace-nowrap text-slate-300">
                          <div>
                            {rec.spreadBps !== null ? rec.spreadBps.toFixed(1) : '—'} /{' '}
                            {rec.slippageBps !== null ? rec.slippageBps.toFixed(1) : '—'}
                          </div>
                          <div className="text-[11px] text-slate-400 mt-0.5">
                            Fund {rec.fundingBps !== null ? `${rec.fundingBps.toFixed(2)} bps` : '—'}
                          </div>
                        </td>

                        <td className="py-2.5 px-2 align-top text-right font-mono tabular-nums whitespace-nowrap">
                          <div className={`font-semibold ${outcomeTextTone(rec.outcomeBucket)}`}>
                            {rec.exitOutcome ?? rec.lifecycleState} ({fmtR(rec.realizedR, true)})
                          </div>
                          <div className="text-[11px] text-slate-400 mt-0.5">
                            MAE {fmtR(rec.maeR)} · MFE {fmtR(rec.mfeR)}
                          </div>
                        </td>

                        <td className="py-2.5 px-2 align-top">
                          {rec.lossCauses.length === 0 ? (
                            <span className="text-slate-500">—</span>
                          ) : (
                            <div className="flex flex-col gap-0.5">
                              {rec.lossCauses.map((c) => (
                                <span key={c} className={`font-medium ${causeTextTone(c)}`}>
                                  {LOSS_CAUSE_LABELS[c]}
                                </span>
                              ))}
                            </div>
                          )}
                        </td>

                        <td className="py-2.5 pl-2 align-top text-right whitespace-nowrap">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setReplaySignalId(rec.signalId);
                            }}
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium bg-[#132038] hover:bg-[#1C2E52] border border-[#243656] text-teal-300 rounded cursor-pointer"
                          >
                            <CandlestickChart className="w-3 h-3" />
                            <span>Replay</span>
                          </button>
                        </td>
                      </tr>

                      {isExpanded && (
                        <tr className="bg-[#080E1A]">
                          <td colSpan={10} className="p-4 border-t border-[#1E2E4A]">
                            <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 text-xs">
                              <div className="space-y-1.5">
                                <div className="font-semibold text-slate-200 pb-1 border-b border-[#1A2844]">
                                  1. Identification, Regime &amp; Structure
                                </div>
                                <div className="flex justify-between gap-2">
                                  <span className="text-slate-400">Signal ID</span>
                                  <span className="font-mono text-slate-200">{rec.signalId}</span>
                                </div>
                                <div className="flex justify-between gap-2">
                                  <span className="text-slate-400">Verification</span>
                                  <span className="font-mono text-emerald-300">
                                    {rec.verificationResult} ({rec.verificationId})
                                  </span>
                                </div>
                                <div className="flex justify-between gap-2">
                                  <span className="text-slate-400">Regimes (15m / 1h / 4h)</span>
                                  <span className="font-mono text-slate-200">
                                    {rec.regime15m} / {rec.regime1h} / {rec.regime4h}
                                  </span>
                                </div>
                                <div className="flex justify-between gap-2">
                                  <span className="text-slate-400">MTF / HTF Alignment</span>
                                  <span className="font-mono text-slate-200">
                                    {rec.mtfAlignment} · {rec.htfAlignment}
                                  </span>
                                </div>
                                <div className="flex justify-between gap-2">
                                  <span className="text-slate-400">BOS / CHOCH State</span>
                                  <span className="font-mono text-slate-200">{rec.bosChochState}</span>
                                </div>
                                <div className="flex justify-between gap-2">
                                  <span className="text-slate-400">Liquidity Sweep Status</span>
                                  <span className="font-mono text-slate-200">
                                    {rec.liquiditySweepStatus}
                                  </span>
                                </div>
                              </div>

                              <div className="space-y-1.5">
                                <div className="font-semibold text-slate-200 pb-1 border-b border-[#1A2844]">
                                  2. Entry, Execution Costs &amp; Lifecycle
                                </div>
                                <div className="flex justify-between gap-2">
                                  <span className="text-slate-400">Entry Zone</span>
                                  <span className="font-mono text-slate-200">
                                    {formatPrice(rec.entryZone.low)} – {formatPrice(rec.entryZone.high)} (Ref{' '}
                                    {formatPrice(rec.entryZone.referenceEntry)})
                                  </span>
                                </div>
                                <div className="flex justify-between gap-2">
                                  <span className="text-slate-400">Entry Observed</span>
                                  <span className="font-mono text-slate-200">
                                    {rec.entryObservedAt
                                      ? `${formatTimestamp(rec.entryObservedAt, settings.timezone)} @ ${formatPrice(rec.entryObservedPrice)}`
                                      : 'Not triggered'}
                                  </span>
                                </div>
                                <div className="flex justify-between gap-2">
                                  <span className="text-slate-400">Exit Observed</span>
                                  <span className="font-mono text-slate-200">
                                    {rec.exitObservedAt
                                      ? `${formatTimestamp(rec.exitObservedAt, settings.timezone)} @ ${formatPrice(rec.exitObservedPrice)}`
                                      : 'Pending'}
                                  </span>
                                </div>
                                <div className="flex justify-between gap-2">
                                  <span className="text-slate-400">SL / Targets (T1–T3)</span>
                                  <span className="font-mono text-slate-200">
                                    SL {formatPrice(rec.stopLoss)} ({rec.stopDistancePct.toFixed(2)}%) ·{' '}
                                    {rec.targets.map((t) => `${t.level}:${formatPrice(t.price)}`).join(' · ')}
                                  </span>
                                </div>
                                <div className="flex justify-between gap-2">
                                  <span className="text-slate-400">Deviation (Plan / Fill)</span>
                                  <span className="font-mono text-slate-200">
                                    {rec.plannedEntryDeviationPct !== null
                                      ? `${rec.plannedEntryDeviationPct.toFixed(3)}%`
                                      : '—'}{' '}
                                    /{' '}
                                    {rec.observedFillDeviationPct !== null
                                      ? `${rec.observedFillDeviationPct.toFixed(3)}%`
                                      : '—'}
                                  </span>
                                </div>
                                <div className="flex justify-between gap-2">
                                  <span className="text-slate-400">Spd / Slip / Fund / Depth</span>
                                  <span className="font-mono text-slate-200">
                                    {fmtBps(rec.spreadBps)} · {fmtBps(rec.slippageBps)} ·{' '}
                                    {fmtBps(rec.fundingBps)}
                                  </span>
                                </div>
                              </div>

                              <div className="space-y-2">
                                <div className="font-semibold text-slate-200 pb-1 border-b border-[#1A2844]">
                                  3. Root-Cause Evidence &amp; Audit Notes
                                </div>
                                {rec.lossCauseEvidence.length === 0 ? (
                                  <p className="text-slate-400">
                                    No stop-loss or structural invalidation occurred on this signal.
                                  </p>
                                ) : (
                                  <div className="space-y-2">
                                    {rec.lossCauseEvidence.map((ev) => (
                                      <div key={ev.cause} className="space-y-0.5">
                                        <div className={`font-semibold ${causeTextTone(ev.cause)}`}>
                                          {LOSS_CAUSE_LABELS[ev.cause]}
                                        </div>
                                        <div className="text-slate-300">{ev.summary}</div>
                                        <ul className="list-disc list-inside text-[11px] font-mono text-slate-400">
                                          {ev.evidence.map((line, idx) => (
                                            <li key={idx}>{line}</li>
                                          ))}
                                        </ul>
                                      </div>
                                    ))}
                                  </div>
                                )}

                                {rec.auditNotes.length > 0 && (
                                  <div className="pt-1.5 border-t border-[#152238] space-y-1">
                                    <div className="text-[11px] font-medium text-slate-300">
                                      Diagnostic Notes ({rec.evidenceCompleteness})
                                    </div>
                                    {rec.auditNotes.map((note, idx) => (
                                      <p key={idx} className="text-[11px] text-slate-400">
                                        · {note}
                                      </p>
                                    ))}
                                  </div>
                                )}
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <SignalReplayDrawer
        apiBaseUrl={settings.apiBaseUrl}
        signalId={replaySignalId}
        onClose={() => setReplaySignalId(null)}
        onInspectSignalCenter={onInspectSignalCenter}
      />
    </div>
  );
};

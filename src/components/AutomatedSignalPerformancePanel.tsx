import React, { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { TelegramSignalScorecardWidget } from './TelegramSignalScorecardWidget.tsx';
import { ActionButton, ErrorBanner } from './ui.tsx';
import { useAppState } from '../context/AppContext.tsx';
import {
  SUPPORTED_EXCHANGES,
  type AutomatedSignalPerformanceReport,
  type CandidateProfileTag,
  type ExchangeId,
  type PrimaryTimeframe,
  type SignalLifecycleState,
  type SignalPerformanceGroupRow,
} from '../types/market.ts';
import { api } from '../utils/api.ts';
import { formatBps, formatNumber } from '../utils/format.ts';

interface AutomatedSignalPerformancePanelProps {
  apiBaseUrl: string;
  heading?: string;
  onInspectSignal?: (signalId: string) => void;
}

const TIMEFRAMES: PrimaryTimeframe[] = ['5m', '15m', '1h', '4h', '1d'];
const DISPLAY_STATES: SignalLifecycleState[] = [
  'PUBLISHED',
  'PENDING_ENTRY',
  'ACTIVE_MONITORING',
  'TARGET_1_OBSERVED',
  'TARGET_2_OBSERVED',
  'TARGET_3_OBSERVED',
  'STOP_LOSS_OBSERVED',
  'AMBIGUOUS',
  'INVALIDATED',
  'EXPIRED',
  'CLOSED',
];

function fmtPct(v: number | null): string {
  return v !== null && Number.isFinite(v) ? `${v.toFixed(1)}%` : 'N/A';
}

function fmtR(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return 'N/A';
  return `${v >= 0 ? '+' : ''}${formatNumber(v, 2)}R`;
}

export const AutomatedSignalPerformancePanel: React.FC<AutomatedSignalPerformancePanelProps> = ({
  apiBaseUrl,
  heading = 'D. Automated Research Signal Lifecycle Performance (Strictly Segregated)',
  onInspectSignal,
}) => {
  const { signalPushVersion } = useAppState();
  const [report, setReport] = useState<AutomatedSignalPerformanceReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [profile, setProfile] = useState<'ALL' | CandidateProfileTag>('ALL');
  const [direction, setDirection] = useState<'ALL' | 'LONG' | 'SHORT'>('ALL');
  const [timeframe, setTimeframe] = useState<'ALL' | PrimaryTimeframe>('ALL');
  const [exchange, setExchange] = useState<'ALL' | ExchangeId>('ALL');

  const fetchPerformance = useCallback(async () => {
    setLoading(true);
    try {
      const data = await api.getSignalPerformance(apiBaseUrl, {
        profile: profile === 'ALL' ? undefined : profile,
        direction: direction === 'ALL' ? undefined : direction,
        timeframe: timeframe === 'ALL' ? undefined : timeframe,
        exchange: exchange === 'ALL' ? undefined : exchange,
      });
      setReport(data);
      setError(null);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Failed to load automated signal performance metrics');
    } finally {
      setLoading(false);
    }
  }, [apiBaseUrl, profile, direction, timeframe, exchange]);

  useEffect(() => {
    void fetchPerformance();
  }, [fetchPerformance, signalPushVersion]);

  const s = report?.summary;

  const renderGroupTable = (title: string, rows: SignalPerformanceGroupRow[]) => (
    <div className="space-y-2">
      <div className="text-xs font-medium text-slate-200">{title}</div>
      {rows.length === 0 ? (
        <div className="text-xs text-slate-500">No published automated signals in this segment yet.</div>
      ) : (
        <div className="overflow-x-auto border border-[#1A2844] rounded">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-[#1A2844] text-slate-400 text-left bg-[#080E1A]">
                <th className="py-2 px-3 font-medium">Segment</th>
                <th className="py-2 px-2.5 font-medium text-right">Pub / Trig</th>
                <th className="py-2 px-2.5 font-medium text-right">T1 / T2 / T3</th>
                <th className="py-2 px-2.5 font-medium text-right">SL / Amb / Exp</th>
                <th className="py-2 px-2.5 font-medium text-right">Target &gt; SL</th>
                <th className="py-2 px-3 font-medium text-right">Cons. R</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#15223D]">
              {rows.map((row) => (
                <tr key={row.key} className="hover:bg-[#111C33]">
                  <td className="py-2 px-3 font-medium text-slate-200 whitespace-nowrap">{row.key}</td>
                  <td className="py-2 px-2.5 text-right font-mono tabular text-slate-300 whitespace-nowrap">
                    {row.totalPublished} / {row.triggeredCount}
                  </td>
                  <td className="py-2 px-2.5 text-right font-mono tabular text-emerald-300 whitespace-nowrap">
                    {row.t1ObservedCount} / {row.t2ObservedCount} / {row.t3ObservedCount}
                  </td>
                  <td className="py-2 px-2.5 text-right font-mono tabular text-slate-400 whitespace-nowrap">
                    <span className="text-rose-300">{row.pureStopLossCount}</span> /{' '}
                    <span className="text-amber-300">{row.ambiguousCount}</span> / {row.expiredCount}
                  </td>
                  <td className="py-2 px-2.5 text-right font-mono tabular text-slate-200 whitespace-nowrap">
                    {fmtPct(row.targetReachedBeforeStopPct)}
                  </td>
                  <td
                    className={`py-2 px-3 text-right font-mono tabular whitespace-nowrap ${
                      row.avgConservativeR === null
                        ? 'text-slate-500'
                        : row.avgConservativeR >= 0
                          ? 'text-emerald-300'
                          : 'text-rose-300'
                    }`}
                  >
                    {fmtR(row.avgConservativeR)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );

  return (
    <div className="space-y-5">
      <TelegramSignalScorecardWidget
        apiBaseUrl={apiBaseUrl}
        filters={{
          profile: profile === 'ALL' ? undefined : profile,
          direction: direction === 'ALL' ? undefined : direction,
          timeframe: timeframe === 'ALL' ? undefined : timeframe,
          exchange: exchange === 'ALL' ? undefined : exchange,
        }}
        onInspectSignal={onInspectSignal}
      />

      <section className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 lg:p-5 space-y-5">
      {/* Header + Filter Controls */}
      <div className="flex flex-wrap items-start justify-between gap-3 pb-3 border-b border-[#1A2844]">
        <div className="space-y-1 max-w-3xl">
          <h2 className="text-sm font-semibold text-slate-100">{heading}</h2>
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
            <span className="text-teal-300 font-medium">AUTOMATED_RESEARCH_SIGNALS_ONLY</span>
            <span aria-hidden="true">·</span>
            <span>Isolated from Scanner, Paper Ledger &amp; Backtests</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono text-slate-300">signal_approved=false</span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs shrink-0">
          <select
            aria-label="Filter performance by profile"
            value={profile}
            onChange={(e) => setProfile(e.target.value as 'ALL' | CandidateProfileTag)}
            className="px-2 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-200"
          >
            <option value="ALL">All Profiles</option>
            <option value="MAJOR_COINS">Profile A: Major Coins</option>
            <option value="SMALL_CAP_FUTURES">Profile B: Small-Cap</option>
          </select>
          <select
            aria-label="Filter performance by direction"
            value={direction}
            onChange={(e) => setDirection(e.target.value as 'ALL' | 'LONG' | 'SHORT')}
            className="px-2 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-200"
          >
            <option value="ALL">All Directions</option>
            <option value="LONG">LONG</option>
            <option value="SHORT">SHORT</option>
          </select>
          <select
            aria-label="Filter performance by timeframe"
            value={timeframe}
            onChange={(e) => setTimeframe(e.target.value as 'ALL' | PrimaryTimeframe)}
            className="px-2 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-200"
          >
            <option value="ALL">All Timeframes</option>
            {TIMEFRAMES.map((tf) => (
              <option key={tf} value={tf}>
                {tf}
              </option>
            ))}
          </select>
          <select
            aria-label="Filter performance by exchange"
            value={exchange}
            onChange={(e) => setExchange(e.target.value as 'ALL' | ExchangeId)}
            className="px-2 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-200"
          >
            <option value="ALL">All Exchanges</option>
            {SUPPORTED_EXCHANGES.map((ex) => (
              <option key={ex} value={ex}>
                {ex.toUpperCase()}
              </option>
            ))}
          </select>
          <ActionButton variant="secondary" onClick={fetchPerformance} loading={loading}>
            {!loading && <RefreshCw className="w-3.5 h-3.5" />}
            Refresh
          </ActionButton>
        </div>
      </div>

      {error && <ErrorBanner title="Signal Performance Error" message={error} onRetry={fetchPerformance} />}

      {report && s && (
        <div className="space-y-5 text-xs">
          {/* Primary Outcome KPIs */}
          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-4 pb-4 border-b border-[#1A2844]">
            <div>
              <div className="text-slate-400">Published / Trig.</div>
              <div className="mt-0.5 text-base font-semibold font-mono tabular text-slate-100">
                {s.totalPublished} / {s.triggeredCount}
              </div>
              <div className="text-[11px] text-slate-500 tabular">
                Trigger {fmtPct(s.entryTriggerRatePct)}
              </div>
            </div>
            <div>
              <div className="text-slate-400">T1 Hit (Triggered)</div>
              <div className="mt-0.5 text-base font-semibold font-mono tabular text-emerald-300">
                {s.t1ObservedCount}
              </div>
              <div className="text-[11px] text-slate-500 tabular">{fmtPct(s.t1HitRateOfTriggeredPct)}</div>
            </div>
            <div>
              <div className="text-slate-400">T2 Hit (Triggered)</div>
              <div className="mt-0.5 text-base font-semibold font-mono tabular text-emerald-300">
                {s.t2ObservedCount}
              </div>
              <div className="text-[11px] text-slate-500 tabular">{fmtPct(s.t2HitRateOfTriggeredPct)}</div>
            </div>
            <div>
              <div className="text-slate-400">T3 Full Hit</div>
              <div className="mt-0.5 text-base font-semibold font-mono tabular text-teal-300">
                {s.t3ObservedCount}
              </div>
              <div className="text-[11px] text-slate-500 tabular">{fmtPct(s.t3HitRateOfTriggeredPct)}</div>
            </div>
            <div>
              <div className="text-slate-400">Target &gt; Stop</div>
              <div className="mt-0.5 text-base font-semibold font-mono tabular text-slate-100">
                {fmtPct(s.targetReachedBeforeStopPct)}
              </div>
              <div className="text-[11px] text-slate-500 tabular">
                {s.resolvedDecisiveCount} decisive
              </div>
            </div>
            <div>
              <div className="text-slate-400">Pure Stop-Loss</div>
              <div className="mt-0.5 text-base font-semibold font-mono tabular text-rose-300">
                {s.pureStopLossCount}
              </div>
              <div className="text-[11px] text-slate-500 tabular">{fmtPct(s.pureStopLossRatePct)}</div>
            </div>
            <div>
              <div className="text-slate-400">Ambiguous / Non-Dec.</div>
              <div className="mt-0.5 text-base font-semibold font-mono tabular text-amber-300">
                {s.ambiguousCount}
              </div>
              <div className="text-[11px] text-slate-500 tabular">
                Exp {s.expiredCount} · Inv {s.invalidatedCount} · Cls {s.manualClosedCount}
              </div>
            </div>
            <div>
              <div className="text-slate-400">Conservative Avg R</div>
              <div
                className={`mt-0.5 text-base font-semibold font-mono tabular ${
                  s.avgConservativeR === null
                    ? 'text-slate-400'
                    : s.avgConservativeR >= 0
                      ? 'text-emerald-300'
                      : 'text-rose-300'
                }`}
              >
                {fmtR(s.avgConservativeR)}
              </div>
              <div className="text-[11px] text-slate-500 tabular">
                PF {s.profitFactorR !== null ? formatNumber(s.profitFactorR, 2) : 'N/A'} · Sum{' '}
                {fmtR(s.totalConservativeR)}
              </div>
            </div>
          </div>

          {/* Secondary Telemetry: MFE/MAE & Execution Quality */}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-4 pb-4 border-b border-[#1A2844]">
            <div>
              <div className="text-slate-400">Avg Planned R:R</div>
              <div className="mt-0.5 font-mono tabular text-slate-200 font-medium">
                {s.avgPlannedRR !== null ? `1:${formatNumber(s.avgPlannedRR, 2)}` : 'N/A'}
              </div>
            </div>
            <div>
              <div className="text-slate-400">Avg MFE (Triggered)</div>
              <div className="mt-0.5 font-mono tabular text-emerald-300 font-medium">
                {s.avgMfeR !== null ? `${formatNumber(s.avgMfeR, 2)}R` : 'N/A'}
              </div>
            </div>
            <div>
              <div className="text-slate-400">Avg MAE (Triggered)</div>
              <div className="mt-0.5 font-mono tabular text-rose-300 font-medium">
                {s.avgMaeR !== null ? `${formatNumber(s.avgMaeR, 2)}R` : 'N/A'}
              </div>
            </div>
            <div>
              <div className="text-slate-400">Avg Spread</div>
              <div className="mt-0.5 font-mono tabular text-slate-200 font-medium">
                {formatBps(s.avgSpreadBps)}
              </div>
            </div>
            <div>
              <div className="text-slate-400">Avg Slippage</div>
              <div className="mt-0.5 font-mono tabular text-slate-200 font-medium">
                {formatBps(s.avgSlippageBps)}
              </div>
            </div>
            <div>
              <div className="text-slate-400">Avg Adverse Funding</div>
              <div className="mt-0.5 font-mono tabular text-slate-200 font-medium">
                {formatBps(s.avgAdverseFundingBps)}
              </div>
            </div>
          </div>

          {/* 11-State Lifecycle Count Distribution */}
          <div className="space-y-1.5 pb-4 border-b border-[#1A2844]">
            <div className="text-slate-300 font-medium">11-State Lifecycle Distribution</div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px] font-mono tabular text-slate-400">
              {DISPLAY_STATES.map((st) => (
                <span key={st}>
                  {st}: <span className="text-slate-200 font-semibold">{report.byState[st] ?? 0}</span>
                </span>
              ))}
            </div>
          </div>

          {/* Grouped Breakdown Tables */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            {renderGroupTable('Breakdown by Direction (LONG vs SHORT)', report.byDirection)}
            {renderGroupTable('Breakdown by Preferred Exchange', report.byExchange)}
            {renderGroupTable('Breakdown by Primary Timeframe', report.byTimeframe)}
            {renderGroupTable('Breakdown by Universe Profile', report.byProfile)}
            {report.byHierarchicalRegime &&
              renderGroupTable('Breakdown by Hierarchical Regime (15M / 1H / 4H)', report.byHierarchicalRegime)}
            {report.byRegimePolicy &&
              renderGroupTable('Breakdown by Regime Policy Mode', report.byRegimePolicy)}
            {report.byHigherTimeframeAlignment &&
              renderGroupTable('Breakdown by Higher-Timeframe Alignment', report.byHigherTimeframeAlignment)}
          </div>

          {/* Methodology Transparency Footer */}
          <div className="pt-3 border-t border-[#1A2844] text-[11px] text-slate-400 leading-relaxed">
            <span className="font-medium text-slate-300">Accounting Methodology: </span>
            {report.methodologyNote}
          </div>
        </div>
      )}
    </section>
    </div>
  );
};

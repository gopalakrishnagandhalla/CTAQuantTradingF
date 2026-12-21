import React, { useCallback, useEffect, useState } from 'react';
import { ArrowUpRight, PlayCircle, RefreshCw } from 'lucide-react';
import type { NavSectionId } from '../components/Sidebar.tsx';
import { TelegramDigestPanel } from '../components/TelegramDigestPanel.tsx';
import { TelegramSignalScorecardWidget } from '../components/TelegramSignalScorecardWidget.tsx';
import { ActionButton, ErrorBanner } from '../components/ui.tsx';
import { useAppState } from '../context/AppContext.tsx';
import {
  SUPPORTED_EXCHANGES,
  type AutomatedSignalPerformanceReport,
  type CandidateProfileTag,
  type ExchangeId,
  type PrimaryTimeframe,
  type SignalPerformanceGroupRow,
  type UserSettings,
} from '../types/market.ts';
import { api } from '../utils/api.ts';
import { formatNumber } from '../utils/format.ts';

interface TelegramScorecardPageProps {
  settings: UserSettings;
  onNavigate: (section: NavSectionId) => void;
}

const TIMEFRAMES: PrimaryTimeframe[] = ['5m', '15m', '1h', '4h', '1d'];

function fmtPct(v: number | null): string {
  return v !== null && Number.isFinite(v) ? `${v.toFixed(1)}%` : 'N/A';
}

function fmtR(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return 'N/A';
  return `${v >= 0 ? '+' : ''}${formatNumber(v, 2)}R`;
}

export const TelegramScorecardPage: React.FC<TelegramScorecardPageProps> = ({
  settings,
  onNavigate,
}) => {
  const { signalPushVersion, wsConnectionState } = useAppState();
  const [profile, setProfile] = useState<'ALL' | CandidateProfileTag>('ALL');
  const [direction, setDirection] = useState<'ALL' | 'LONG' | 'SHORT'>('ALL');
  const [timeframe, setTimeframe] = useState<'ALL' | PrimaryTimeframe>('ALL');
  const [exchange, setExchange] = useState<'ALL' | ExchangeId>('ALL');

  const [refreshKey, setRefreshKey] = useState(0);
  const [runningMonitor, setRunningMonitor] = useState(false);
  const [monitorNotice, setMonitorNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [breakdownReport, setBreakdownReport] = useState<AutomatedSignalPerformanceReport | null>(
    null
  );
  const [loadingBreakdown, setLoadingBreakdown] = useState(true);

  const loadBreakdowns = useCallback(async () => {
    setLoadingBreakdown(true);
    try {
      const data = await api.getSignalPerformance(settings.apiBaseUrl, {
        profile: profile === 'ALL' ? undefined : profile,
        direction: direction === 'ALL' ? undefined : direction,
        timeframe: timeframe === 'ALL' ? undefined : timeframe,
        exchange: exchange === 'ALL' ? undefined : exchange,
      });
      setBreakdownReport(data);
      setError(null);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Failed to load segmented signal breakdowns');
    } finally {
      setLoadingBreakdown(false);
    }
  }, [settings.apiBaseUrl, profile, direction, timeframe, exchange]);

  useEffect(() => {
    void loadBreakdowns();
  }, [loadBreakdowns, refreshKey, signalPushVersion]);

  const handleRunLifecycleCheck = async () => {
    setRunningMonitor(true);
    setError(null);
    setMonitorNotice(null);
    try {
      const mon = await api.runLifecycleMonitor(settings.apiBaseUrl);
      setMonitorNotice(
        `Lifecycle sweep ${mon.monitorRunId}: checked ${mon.signalsChecked} active signal(s) · ${mon.transitionsCount} transition(s) · ${mon.ambiguousCount} ambiguous · ${mon.expiredCount} expired.`
      );
      setRefreshKey((k) => k + 1);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Failed to run lifecycle monitor sweep');
    } finally {
      setRunningMonitor(false);
    }
  };

  const resetFilters = () => {
    setProfile('ALL');
    setDirection('ALL');
    setTimeframe('ALL');
    setExchange('ALL');
  };

  const hasActiveFilters =
    profile !== 'ALL' || direction !== 'ALL' || timeframe !== 'ALL' || exchange !== 'ALL';

  const renderBreakdownTable = (title: string, rows: SignalPerformanceGroupRow[]) => (
    <div className="space-y-2">
      <div className="text-xs font-semibold text-slate-200">{title}</div>
      {rows.length === 0 ? (
        <div className="text-xs text-slate-500 py-3 border border-[#1A2844] rounded px-3 bg-[#080E1A]">
          No automated signals recorded in this segment yet.
        </div>
      ) : (
        <div className="overflow-x-auto border border-[#1A2844] rounded">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-[#1A2844] text-slate-400 text-left bg-[#080E1A]">
                <th className="py-2 px-3 font-medium">Segment</th>
                <th className="py-2 px-2.5 font-medium text-right">Pub / Trig</th>
                <th className="py-2 px-2.5 font-medium text-right">T1 / T2 / T3</th>
                <th className="py-2 px-2.5 font-medium text-right">SL / Amb / Exp</th>
                <th className="py-2 px-2.5 font-medium text-right">Hit Rate</th>
                <th className="py-2 px-3 font-medium text-right">Avg R</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#15223D]">
              {rows.map((row) => (
                <tr key={row.key} className="hover:bg-[#111C33]">
                  <td className="py-2 px-3 font-medium text-slate-200 whitespace-nowrap">
                    {row.key}
                  </td>
                  <td className="py-2 px-2.5 text-right font-mono tabular-nums text-slate-300 whitespace-nowrap">
                    {row.totalPublished} / {row.triggeredCount}
                  </td>
                  <td className="py-2 px-2.5 text-right font-mono tabular-nums text-emerald-300 whitespace-nowrap">
                    {row.t1ObservedCount} / {row.t2ObservedCount} / {row.t3ObservedCount}
                  </td>
                  <td className="py-2 px-2.5 text-right font-mono tabular-nums text-slate-400 whitespace-nowrap">
                    <span className="text-rose-300">{row.pureStopLossCount}</span> /{' '}
                    <span className="text-amber-300">{row.ambiguousCount}</span> / {row.expiredCount}
                  </td>
                  <td className="py-2 px-2.5 text-right font-mono tabular-nums text-slate-200 whitespace-nowrap">
                    {fmtPct(row.targetReachedBeforeStopPct)}
                  </td>
                  <td
                    className={`py-2 px-3 text-right font-mono tabular-nums whitespace-nowrap ${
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
      {/* Page Header & Global Filter Toolbar */}
      <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 lg:p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1 max-w-3xl">
            <h1 className="text-lg font-semibold text-slate-100 tracking-tight">
              Telegram Signal Performance Scorecard
            </h1>
            <p className="text-xs text-slate-400 leading-relaxed">
              Dedicated institutional tracker for closed automated research signals and Telegram
              channel broadcasts. Measures target hit rate, average achieved risk-to-reward, and net
              PnL strictly separated from paper trading and historical backtests.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <ActionButton
              variant="primary"
              onClick={handleRunLifecycleCheck}
              loading={runningMonitor}
            >
              {!runningMonitor && <PlayCircle className="w-3.5 h-3.5" />}
              Run Lifecycle Check
            </ActionButton>
            <ActionButton
              variant="secondary"
              onClick={() => onNavigate('signal-center')}
            >
              <span>Signal Center</span>
              <ArrowUpRight className="w-3.5 h-3.5" />
            </ActionButton>
            <ActionButton
              variant="secondary"
              onClick={() => setRefreshKey((k) => k + 1)}
              loading={loadingBreakdown}
            >
              {!loadingBreakdown && <RefreshCw className="w-3.5 h-3.5" />}
              Refresh
            </ActionButton>
          </div>
        </div>

        {/* Multi-Dimensional Filter Strip */}
        <div className="pt-3 border-t border-[#1A2844] flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Filter scorecard by asset profile"
              value={profile}
              onChange={(e) => setProfile(e.target.value as 'ALL' | CandidateProfileTag)}
              className="px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-200 cursor-pointer"
            >
              <option value="ALL">All Asset Profiles</option>
              <option value="MAJOR_COINS">Profile A: Major Coins</option>
              <option value="MID_CAP">Profile B: Mid-Cap ($50M–$500M)</option>
              <option value="MICRO_CAP">Profile C: Micro-Cap ($1M–$50M)</option>
              <option value="SMALL_CAP_FUTURES">Legacy: Small-Cap Futures</option>
            </select>

            <select
              aria-label="Filter scorecard by direction"
              value={direction}
              onChange={(e) => setDirection(e.target.value as 'ALL' | 'LONG' | 'SHORT')}
              className="px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-200 cursor-pointer"
            >
              <option value="ALL">All Directions</option>
              <option value="LONG">LONG Only</option>
              <option value="SHORT">SHORT Only</option>
            </select>

            <select
              aria-label="Filter scorecard by timeframe"
              value={timeframe}
              onChange={(e) => setTimeframe(e.target.value as 'ALL' | PrimaryTimeframe)}
              className="px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-200 cursor-pointer"
            >
              <option value="ALL">All Timeframes</option>
              {TIMEFRAMES.map((tf) => (
                <option key={tf} value={tf}>
                  {tf}
                </option>
              ))}
            </select>

            <select
              aria-label="Filter scorecard by exchange"
              value={exchange}
              onChange={(e) => setExchange(e.target.value as 'ALL' | ExchangeId)}
              className="px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-200 cursor-pointer"
            >
              <option value="ALL">All Exchanges</option>
              {SUPPORTED_EXCHANGES.map((ex) => (
                <option key={ex} value={ex}>
                  {ex.toUpperCase()}
                </option>
              ))}
            </select>

            {hasActiveFilters && (
              <button
                type="button"
                onClick={resetFilters}
                className="px-2.5 py-1.5 text-teal-400 hover:text-teal-300 cursor-pointer"
              >
                Reset Filters
              </button>
            )}
          </div>

          <div className="flex items-center gap-3 text-[11px] font-mono">
            <span className="text-slate-500">
              Dataset: TELEGRAM_AUTOMATED_SIGNAL_SCORECARD · Segregated
            </span>
            <span
              className={`inline-flex items-center gap-1.5 ${
                wsConnectionState === 'connected' ? 'text-emerald-300' : 'text-amber-300'
              }`}
            >
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  wsConnectionState === 'connected' ? 'bg-emerald-400 animate-pulse' : 'bg-amber-400'
                }`}
              />
              {wsConnectionState === 'connected' ? 'Live WS Sync' : `WS ${wsConnectionState.toUpperCase()}`}
            </span>
          </div>
        </div>
      </div>

      {monitorNotice && (
        <div className="px-4 py-2.5 rounded bg-[#0C1425] border border-teal-500/35 text-xs text-teal-200 flex items-center justify-between gap-3">
          <span>{monitorNotice}</span>
          <button
            type="button"
            onClick={() => setMonitorNotice(null)}
            className="text-slate-400 hover:text-slate-200 cursor-pointer"
          >
            Dismiss
          </button>
        </div>
      )}

      {error && (
        <ErrorBanner title="Scorecard Error" message={error} onRetry={() => setRefreshKey((k) => k + 1)} />
      )}

      {/* Full-Featured Telegram Signal Performance Scorecard */}
      <TelegramSignalScorecardWidget
        apiBaseUrl={settings.apiBaseUrl}
        refreshKey={refreshKey}
        filters={{
          profile: profile === 'ALL' ? undefined : profile,
          direction: direction === 'ALL' ? undefined : direction,
          timeframe: timeframe === 'ALL' ? undefined : timeframe,
          exchange: exchange === 'ALL' ? undefined : exchange,
        }}
        onOpenSignalCenter={() => onNavigate('signal-center')}
      />

      {/* Automated Daily / Weekly Telegram Performance Digest */}
      <TelegramDigestPanel
        apiBaseUrl={settings.apiBaseUrl}
        refreshKey={refreshKey}
        onDigestDispatched={() => setRefreshKey((k) => k + 1)}
      />

      {/* Segmented Attribution Breakdowns */}
      {breakdownReport && (
        <section className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 lg:p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[#1A2844]">
            <div>
              <h2 className="text-sm font-semibold text-slate-100">
                Performance Attribution by Segment
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                Closed-candle target progression broken down across direction, venue, timeframe, and
                asset tier
              </p>
            </div>
            <span className="text-xs font-mono tabular-nums text-slate-400">
              {breakdownReport.summary.totalPublished} published ·{' '}
              {breakdownReport.summary.resolvedDecisiveCount} decisive closes
            </span>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            {renderBreakdownTable('By Direction (LONG vs SHORT)', breakdownReport.byDirection)}
            {renderBreakdownTable('By Preferred Venue', breakdownReport.byExchange)}
            {renderBreakdownTable('By Timeframe', breakdownReport.byTimeframe)}
            {renderBreakdownTable('By Asset Profile', breakdownReport.byProfile)}
          </div>
        </section>
      )}
    </div>
  );
};

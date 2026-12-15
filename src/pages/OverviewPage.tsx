import React from 'react';
import { ArrowRight } from 'lucide-react';
import type { NavSectionId } from '../components/Sidebar.tsx';
import { StatusBadge } from '../components/StatusBadge.tsx';
import { TelegramSignalScorecardWidget } from '../components/TelegramSignalScorecardWidget.tsx';
import { ActionButton, CapabilityMatrixTable, EmptyState, MetricTile, TerminalCard } from '../components/ui.tsx';
import type {
  DiscoveredAsset,
  ExchangeId,
  FullAnalysisReport,
  NormalizedContract,
  PaperTrade,
  ResearchJournalEntry,
  ScannerRunResult,
  UserSettings,
  WatchlistItem,
} from '../types/market.ts';
import type { SystemStatusResponse } from '../utils/api.ts';
import {
  formatAgeMs,
  formatNumber,
  formatPrice,
  formatTimestamp,
  formatUsdCompact,
} from '../utils/format.ts';

interface OverviewPageProps {
  systemStatus: SystemStatusResponse | null;
  discoveredAssets: DiscoveredAsset[] | null;
  contracts: NormalizedContract[] | null;
  recentAnalyses: FullAnalysisReport[];
  lastScannerRun: ScannerRunResult | null;
  watchlist: WatchlistItem[];
  journal: ResearchJournalEntry[];
  paperTrades: PaperTrade[];
  settings: UserSettings;
  onNavigate: (section: NavSectionId) => void;
  onOpenInAnalysis: (exchange: ExchangeId, symbol: string) => void;
}

export const OverviewPage: React.FC<OverviewPageProps> = ({
  systemStatus,
  discoveredAssets,
  contracts,
  recentAnalyses,
  lastScannerRun,
  watchlist,
  journal,
  paperTrades,
  settings,
  onNavigate,
  onOpenInAnalysis,
}) => {
  const verifiedContracts = contracts ? contracts.filter((c) => c.verified) : null;
  const operationalExchanges = systemStatus
    ? systemStatus.providers.filter(
        (p) => ['binance', 'bybit', 'bitget', 'okx'].includes(p.provider) && p.status === 'OPERATIONAL'
      ).length
    : null;

  const closedPaperTrades = paperTrades.filter((t) => t.outcome !== 'OPEN');
  const paperNetPnl =
    closedPaperTrades.length > 0
      ? closedPaperTrades.reduce((s, t) => s + (t.netPnlUsdt ?? 0), 0)
      : null;

  const latestFreshnessMs =
    recentAnalyses.length > 0 ? recentAnalyses[0].marketData.dataFreshnessMs : null;

  const qualityPassCount = recentAnalyses.filter((a) => a.dataQuality.passed).length;
  const qualityBlockedCount = recentAnalyses.filter((a) => !a.dataQuality.passed).length;

  const kpis: Array<{
    label: string;
    value: string;
    detail: string;
    tone?: 'default' | 'positive' | 'negative' | 'accent';
  }> = [
    {
      label: 'Total Discovered Assets',
      value: discoveredAssets !== null ? discoveredAssets.length.toLocaleString() : 'Not Available',
      detail:
        discoveredAssets !== null
          ? `${discoveredAssets.filter((a) => !a.excluded).length} non-excluded · CoinGecko`
          : 'Load Coin Discovery to populate',
    },
    {
      label: 'Verified USDT Perpetuals',
      value: verifiedContracts !== null ? verifiedContracts.length.toLocaleString() : 'Not Available',
      detail:
        contracts !== null
          ? `${contracts.length} total fetched across exchanges`
          : 'Load Futures Universe to verify',
    },
    {
      label: 'Supported Exchanges',
      value: '4',
      detail:
        operationalExchanges !== null
          ? `${operationalExchanges} operational on last check`
          : 'Binance · Bybit · Bitget · OKX',
      tone: 'accent',
    },
    {
      label: 'Market-Data Freshness',
      value: latestFreshnessMs !== null ? formatAgeMs(latestFreshnessMs) : 'Not Available',
      detail: recentAnalyses[0]
        ? `${recentAnalyses[0].exchange.toUpperCase()} ${recentAnalyses[0].exchangeSymbol}`
        : 'No REST snapshot fetched yet',
    },
    {
      label: 'Active Research Candidates',
      value: lastScannerRun !== null ? String(lastScannerRun.evaluatedCount) : 'Not Available',
      detail: lastScannerRun
        ? `${lastScannerRun.passedFiltersCount} passed · ${lastScannerRun.blockedCount} blocked`
        : 'Run Live Market Scanner',
    },
    {
      label: 'Research Filters Passed',
      value: lastScannerRun !== null ? String(lastScannerRun.passedFiltersCount) : 'Not Available',
      detail: lastScannerRun
        ? `Blocked: ${lastScannerRun.blockedCount} · Rejected: ${lastScannerRun.rejectedCount}`
        : 'Audit trail pending scan',
    },
    {
      label: 'Watchlist Count',
      value: String(watchlist.length),
      detail: `${watchlist.filter((w) => w.favourite).length} favourites · Browser-local`,
    },
    {
      label: 'Paper-Trading Net P&L',
      value: paperNetPnl !== null ? formatUsdCompact(paperNetPnl) : 'Not Available',
      detail:
        paperTrades.length > 0
          ? `${paperTrades.filter((t) => t.outcome === 'OPEN').length} open · ${closedPaperTrades.length} closed`
          : 'No closed paper trades recorded',
      tone: paperNetPnl === null ? 'default' : paperNetPnl >= 0 ? 'positive' : 'negative',
    },
  ];

  return (
    <div className="space-y-6">
      {/* Platform Header Banner */}
      <TerminalCard>
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          <div>
            <h1 className="text-xl font-bold text-slate-100 tracking-tight">
              CTAQuantTrading — Multi-Exchange Crypto Futures Intelligence Platform
            </h1>
            <p className="mt-1 text-sm text-slate-400">
              One Platform. Multiple Intelligence Modules. Research-first multi-exchange verification, fail-closed data quality, and deterministic analysis.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <ActionButton variant="primary" onClick={() => onNavigate('analysis-lab')}>
              Open Analysis Lab
            </ActionButton>
            <ActionButton variant="secondary" onClick={() => onNavigate('scanner')}>
              Launch Market Scanner
            </ActionButton>
            <ActionButton variant="secondary" onClick={() => onNavigate('multi-exchange')}>
              Compare Exchanges
            </ActionButton>
          </div>
        </div>
      </TerminalCard>

      {/* KPI Metrics Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        {kpis.map((kpi) => (
          <MetricTile
            key={kpi.label}
            label={kpi.label}
            value={kpi.value}
            detail={kpi.detail}
            tone={kpi.tone}
          />
        ))}
      </div>

      {/* Dedicated Telegram Signal Performance Scorecard */}
      <TelegramSignalScorecardWidget
        apiBaseUrl={settings.apiBaseUrl}
        compact
        onOpenScorecardPage={() => onNavigate('telegram-scorecard')}
        onOpenSignalCenter={() => onNavigate('signal-center')}
      />

      {/* Main 2-Column Analytical Grid */}
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-6">
        {/* Left 2 Columns: Recently Analyzed, Watchlist / Multi-Exchange Watch, Research Activity */}
        <div className="xl:col-span-2 space-y-6">
          <TerminalCard
            title="Recently Analyzed Instruments"
            subtitle="Deterministic closed-candle snapshots from this server session"
            noPadding
            action={
              <button
                type="button"
                onClick={() => onNavigate('analysis-lab')}
                className="inline-flex items-center gap-1 text-xs text-teal-400 hover:text-teal-300 cursor-pointer"
              >
                Analysis Lab <ArrowRight className="w-3.5 h-3.5" />
              </button>
            }
          >
            {recentAnalyses.length === 0 ? (
              <EmptyState
                title="No instruments analyzed yet"
                description="Select a verified contract in Analysis Lab or run the Live Market Scanner to populate deterministic research snapshots."
                action={
                  <ActionButton variant="secondary" onClick={() => onNavigate('analysis-lab')}>
                    Go to Analysis Lab
                  </ActionButton>
                }
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-[#1A2844] text-slate-400 text-left bg-[#0A1120]">
                      <th className="py-2.5 px-4 font-medium">Instrument</th>
                      <th className="py-2.5 px-3 font-medium">TF</th>
                      <th className="py-2.5 px-3 font-medium text-right">Last Price</th>
                      <th className="py-2.5 px-3 font-medium">Data Quality</th>
                      <th className="py-2.5 px-3 font-medium">MTF</th>
                      <th className="py-2.5 px-3 font-medium">Verifier</th>
                      <th className="py-2.5 px-4 font-medium text-right">Analyzed</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#15223D]">
                    {recentAnalyses.slice(0, 8).map((item) => (
                      <tr
                        key={item.verification.verificationId}
                        onClick={() => onOpenInAnalysis(item.exchange, item.exchangeSymbol)}
                        className="hover:bg-[#111C33] cursor-pointer transition-colors"
                      >
                        <td className="py-2.5 px-4 font-medium text-slate-200 whitespace-nowrap">
                          {item.exchangeSymbol}{' '}
                          <span className="text-slate-500 font-normal">· {item.exchange.toUpperCase()}</span>
                        </td>
                        <td className="py-2.5 px-3 tabular text-slate-300">{item.timeframe}</td>
                        <td className="py-2.5 px-3 tabular text-right text-slate-200">
                          {formatPrice(item.marketData.ticker?.lastPrice)}
                        </td>
                        <td className="py-2.5 px-3">
                          <StatusBadge label={item.dataQuality.status} />
                        </td>
                        <td className="py-2.5 px-3">
                          <StatusBadge label={item.mtf.status} />
                        </td>
                        <td className="py-2.5 px-3">
                          <StatusBadge label={item.verification.overallStatus} />
                        </td>
                        <td className="py-2.5 px-4 tabular text-right text-slate-400 whitespace-nowrap">
                          {formatTimestamp(item.analyzedAt, settings.timezone)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </TerminalCard>

          <TerminalCard
            title="Multi-Exchange Market Watch"
            subtitle="Saved instruments from local watchlist · Live prices load on demand in Analysis Lab or Multi-Exchange Intel"
            noPadding
            action={
              <button
                type="button"
                onClick={() => onNavigate('multi-exchange')}
                className="inline-flex items-center gap-1 text-xs text-teal-400 hover:text-teal-300 cursor-pointer"
              >
                Multi-Exchange Intel <ArrowRight className="w-3.5 h-3.5" />
              </button>
            }
          >
            {watchlist.length === 0 ? (
              <EmptyState
                title="Watchlist is empty"
                description="Save verified perpetual contracts from Futures Universe or Watchlist to track them here without fabricated quotes."
                action={
                  <ActionButton variant="secondary" onClick={() => onNavigate('futures-universe')}>
                    Browse Futures Universe
                  </ActionButton>
                }
              />
            ) : (
              <div className="divide-y divide-[#15223D]">
                {watchlist.slice(0, 6).map((item) => (
                  <div
                    key={item.id}
                    className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs hover:bg-[#111C33] transition-colors"
                  >
                    <div>
                      <span className="font-semibold text-slate-200">{item.exchangeSymbol}</span>
                      <span className="text-slate-500">
                        {' '}· {item.exchange.toUpperCase()} · {item.canonicalAssetId} · TF {item.timeframe}
                      </span>
                      {item.favourite && (
                        <span className="ml-2 text-[11px] text-amber-300 font-medium">Favourite</span>
                      )}
                    </div>
                    <ActionButton
                      variant="ghost"
                      onClick={() => onOpenInAnalysis(item.exchange, item.exchangeSymbol)}
                    >
                      Analyze
                    </ActionButton>
                  </div>
                ))}
              </div>
            )}
          </TerminalCard>

          <TerminalCard
            title="Latest Research Activity (Journal)"
            subtitle="Browser-local research snapshots"
            noPadding
            action={
              <button
                type="button"
                onClick={() => onNavigate('journal')}
                className="inline-flex items-center gap-1 text-xs text-teal-400 hover:text-teal-300 cursor-pointer"
              >
                Open Journal <ArrowRight className="w-3.5 h-3.5" />
              </button>
            }
          >
            {journal.length === 0 ? (
              <EmptyState
                title="No journal entries saved locally"
                description="Save any analysis snapshot from Analysis Lab to begin building your local research audit history."
              />
            ) : (
              <div className="divide-y divide-[#15223D]">
                {journal.slice(0, 5).map((entry) => (
                  <div key={entry.id} className="px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <div>
                      <span className="font-semibold text-slate-200">{entry.exchangeSymbol}</span>
                      <span className="text-slate-500">
                        {' '}· {entry.exchange.toUpperCase()} · {entry.timeframe} · Side: {entry.candidateSide}
                      </span>
                      {entry.notes && <div className="mt-0.5 text-slate-400 truncate max-w-lg">{entry.notes}</div>}
                    </div>
                    <div className="flex items-center gap-2">
                      <StatusBadge label={entry.verifierResult} />
                      <span className="text-slate-500 tabular">
                        {formatTimestamp(entry.analysisTimestamp, settings.timezone)}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </TerminalCard>
        </div>

        {/* Right Column: System Health, Data Quality Summary, Scanner Config Summary */}
        <div className="space-y-6">
          <TerminalCard
            title="Exchange API Health"
            noPadding
            action={
              <button
                type="button"
                onClick={() => onNavigate('system-status')}
                className="text-xs text-teal-400 hover:text-teal-300 cursor-pointer"
              >
                Details
              </button>
            }
          >
            <div className="divide-y divide-[#15223D]">
              {(systemStatus?.providers ?? []).map((p) => (
                <div key={p.provider} className="px-4 py-2.5 flex items-center justify-between text-xs">
                  <div>
                    <div className="font-medium text-slate-200 uppercase">{p.provider}</div>
                    <div className="text-[11px] text-slate-500 tabular">
                      {p.lastLatencyMs !== null ? `${p.lastLatencyMs} ms` : 'Not checked'} · Err: {p.failedRequests}
                    </div>
                  </div>
                  <StatusBadge label={p.status} />
                </div>
              ))}
              {!systemStatus && (
                <div className="p-4 text-xs text-slate-400">System health status not available yet.</div>
              )}
            </div>
          </TerminalCard>

          <TerminalCard title="Market-Data Quality Summary">
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-3 text-xs">
                <div className="p-2.5 bg-[#0A1120] border border-[#1A2844] rounded">
                  <div className="text-slate-400">Session Analyses</div>
                  <div className="mt-1 text-lg font-semibold tabular text-slate-100">{recentAnalyses.length}</div>
                </div>
                <div className="p-2.5 bg-[#0A1120] border border-[#1A2844] rounded">
                  <div className="text-slate-400">Quality Pass / Blocked</div>
                  <div className="mt-1 text-lg font-semibold tabular text-slate-100">
                    {qualityPassCount} / {qualityBlockedCount}
                  </div>
                </div>
              </div>
              <p className="text-[11px] text-slate-500 leading-relaxed">
                Fail-closed enforcement active: analyses require ≥ 60 closed candles, zero forming candles, valid OHLC bounds, and verified contract specifications.
              </p>
            </div>
          </TerminalCard>

          <TerminalCard
            title="Scanner Configuration"
            action={
              <button
                type="button"
                onClick={() => onNavigate('settings')}
                className="text-xs text-teal-400 hover:text-teal-300 cursor-pointer"
              >
                Edit
              </button>
            }
          >
            <div className="space-y-2.5 text-xs">
              <div className="flex justify-between text-slate-400">
                <span>Market Cap Range</span>
                <span className="tabular text-slate-200">
                  {formatUsdCompact(settings.minMarketCapUsd)} – {formatUsdCompact(settings.maxMarketCapUsd)}
                </span>
              </div>
              <div className="flex justify-between text-slate-400">
                <span>Min Exchange Listings</span>
                <span className="tabular text-slate-200">{settings.minExchangeListings} of 4</span>
              </div>
              <div className="flex justify-between text-slate-400">
                <span>Risk-Reward Reference</span>
                <span className="tabular text-slate-200">1:{formatNumber(settings.riskRewardReference, 1)}</span>
              </div>
              <div className="flex justify-between text-slate-400">
                <span>Max Spread / Slippage</span>
                <span className="tabular text-slate-200">
                  {settings.maxSpreadBps} bps / {settings.maxSlippageBps} bps
                </span>
              </div>
              <div className="flex justify-between text-slate-400">
                <span>Max Adverse Funding</span>
                <span className="tabular text-slate-200">{settings.maxAdverseFundingBps} bps</span>
              </div>
            </div>
          </TerminalCard>
        </div>
      </div>

      {/* Platform Module Readiness & Planned / Disabled Capabilities */}
      <TerminalCard
        title="Platform Module Status & Planned Capabilities"
        subtitle="Transparent status for active, browser-local, planned, and permanently disabled capabilities"
        noPadding
        action={
          <button
            type="button"
            onClick={() => onNavigate('system-status')}
            className="inline-flex items-center gap-1 text-xs text-teal-400 hover:text-teal-300 cursor-pointer"
          >
            System Status <ArrowRight className="w-3.5 h-3.5" />
          </button>
        }
      >
        <CapabilityMatrixTable />
      </TerminalCard>
    </div>
  );
};

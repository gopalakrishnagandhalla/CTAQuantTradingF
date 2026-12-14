import React, { useMemo, useState } from 'react';
import {
  BookPlus,
  ChevronDown,
  ChevronRight,
  GitCompare,
  History,
  Radar,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Star,
} from 'lucide-react';
import { AutomatedUniversePanel } from '../components/AutomatedUniversePanel.tsx';
import { StatusBadge } from '../components/StatusBadge.tsx';
import {
  SUPPORTED_EXCHANGES,
  type ExchangeId,
  type PrimaryTimeframe,
  type ScannerCandidateAudit,
  type ScannerRunResult,
  type UserSettings,
} from '../types/market.ts';
import { api } from '../utils/api.ts';
import { formatBps, formatNumber, formatPrice, formatTimestamp, formatUsdCompact } from '../utils/format.ts';

interface ScannerPageProps {
  lastRun: ScannerRunResult | null;
  history: ScannerRunResult[];
  settings: UserSettings;
  onScanComplete: (result: ScannerRunResult) => void;
  onOpenAnalysis: (exchange: ExchangeId, symbol: string) => void;
  onCompareAsset: (canonicalAssetId: string) => void;
  onAddToWatchlist: (exchange: ExchangeId, symbol: string, canonical: string, timeframe: PrimaryTimeframe) => void;
  onSaveCandidateToJournal: (candidate: ScannerCandidateAudit, timeframe: PrimaryTimeframe) => void;
}

const PRIMARY_TIMEFRAMES: PrimaryTimeframe[] = ['5m', '15m', '1h', '4h', '1d'];

export const ScannerPage: React.FC<ScannerPageProps> = ({
  lastRun,
  history,
  settings,
  onScanComplete,
  onOpenAnalysis,
  onCompareAsset,
  onAddToWatchlist,
  onSaveCandidateToJournal,
}) => {
  // Configurable universe & core filter state
  const [enabledExchanges, setEnabledExchanges] = useState<ExchangeId[]>(() =>
    SUPPORTED_EXCHANGES.filter((ex) => settings.enabledExchanges[ex] !== false)
  );
  const [minMcap, setMinMcap] = useState(settings.minMarketCapUsd);
  const [maxMcap, setMaxMcap] = useState(settings.maxMarketCapUsd);
  const [minListings, setMinListings] = useState(settings.minExchangeListings);
  const [timeframe, setTimeframe] = useState<PrimaryTimeframe>(settings.defaultTimeframe);
  const [preferredExchange, setPreferredExchange] = useState<ExchangeId>('bybit');
  const [maxAssets, setMaxAssets] = useState(10);

  // Configurable advanced filter thresholds (R:R, Liquidity, Slippage, Funding)
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [rrReference, setRrReference] = useState(settings.riskRewardReference);
  const [testNotionalUsdt, setTestNotionalUsdt] = useState(settings.testNotionalUsdt);
  const [maxSpreadBps, setMaxSpreadBps] = useState(settings.maxSpreadBps);
  const [maxSlippageBps, setMaxSlippageBps] = useState(settings.maxSlippageBps);
  const [minVisibleDepthUsdt, setMinVisibleDepthUsdt] = useState(settings.minVisibleDepthUsdt);
  const [maxOrderBookAgeSec, setMaxOrderBookAgeSec] = useState(settings.maxOrderBookAgeSec);
  const [maxAdverseFundingBps, setMaxAdverseFundingBps] = useState(settings.maxAdverseFundingBps);

  // View & table filters
  const [activeTab, setActiveTab] = useState<'ACTIVE' | 'AUTO_UNIVERSE' | 'HISTORY'>('ACTIVE');
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'FILTERS_PASSED' | 'BLOCKED' | 'REJECTED'>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [showExcluded, setShowExcluded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);

  const displayedRun = useMemo(() => {
    if (selectedRunId) {
      const found = history.find((r) => r.runId === selectedRunId);
      if (found) return found;
    }
    return lastRun;
  }, [selectedRunId, history, lastRun]);

  const toggleExchange = (ex: ExchangeId) => {
    setEnabledExchanges((prev) => {
      if (prev.includes(ex)) {
        if (prev.length === 1) return prev; // Keep at least 1 exchange
        const next = prev.filter((item) => item !== ex);
        if (minListings > next.length) setMinListings(next.length);
        return next;
      }
      return [...prev, ex];
    });
  };

  const resetDefaults = () => {
    setEnabledExchanges([...SUPPORTED_EXCHANGES]);
    setMinMcap(1_000_000);
    setMaxMcap(50_000_000);
    setMinListings(4);
    setTimeframe('1h');
    setPreferredExchange('bybit');
    setMaxAssets(10);
    setRrReference(3);
    setTestNotionalUsdt(1000);
    setMaxSpreadBps(8);
    setMaxSlippageBps(10);
    setMinVisibleDepthUsdt(10000);
    setMaxOrderBookAgeSec(5);
    setMaxAdverseFundingBps(5);
  };

  const handleRunScan = async (e: React.FormEvent) => {
    e.preventDefault();
    if (minMcap > maxMcap) {
      setError('Minimum market cap cannot exceed maximum market cap.');
      return;
    }
    if (enabledExchanges.length === 0) {
      setError('Select at least one supported exchange.');
      return;
    }
    setLoading(true);
    setError(null);
    setActionMessage(null);
    try {
      const result = await api.runScanner(settings.apiBaseUrl, {
        enabledExchanges,
        minMarketCapUsd: minMcap,
        maxMarketCapUsd: maxMcap,
        minExchangeListings: Math.min(minListings, enabledExchanges.length),
        primaryTimeframe: timeframe,
        preferredExchange,
        riskRewardReference: rrReference,
        maxAssetsToEvaluate: maxAssets,
        testNotionalUsdt,
        maxSpreadBps,
        maxSlippageBps,
        minVisibleDepthUsdt,
        maxOrderBookAgeSec,
        maxAdverseFundingBps,
      });
      setSelectedRunId(result.runId);
      setActiveTab('ACTIVE');
      onScanComplete(result);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Scanner run failed');
    } finally {
      setLoading(false);
    }
  };

  const candidates = useMemo(() => {
    const q = searchQuery.trim().toUpperCase();
    return (displayedRun?.candidates ?? []).filter((c) => {
      if (statusFilter !== 'ALL' && c.overallStatus !== statusFilter) return false;
      if (
        q &&
        !c.canonicalAssetId.includes(q) &&
        !c.assetName.toUpperCase().includes(q) &&
        !(c.exchangeSymbol ?? '').includes(q)
      ) {
        return false;
      }
      return true;
    });
  }, [displayedRun, statusFilter, searchQuery]);

  // Unified Candidate History across all recorded runs
  const historicalCandidateRows = useMemo(() => {
    const q = searchQuery.trim().toUpperCase();
    const rows: Array<{ runId: string; runCompletedAt: string; timeframe: PrimaryTimeframe; candidate: ScannerCandidateAudit }> = [];
    for (const run of history) {
      for (const candidate of run.candidates) {
        if (statusFilter !== 'ALL' && candidate.overallStatus !== statusFilter) continue;
        if (
          q &&
          !candidate.canonicalAssetId.includes(q) &&
          !candidate.assetName.toUpperCase().includes(q) &&
          !(candidate.exchangeSymbol ?? '').includes(q)
        ) {
          continue;
        }
        rows.push({
          runId: run.runId,
          runCompletedAt: run.completedAt,
          timeframe: run.config.primaryTimeframe,
          candidate,
        });
      }
    }
    return rows.slice(0, 150);
  }, [history, statusFilter, searchQuery]);

  return (
    <div className="space-y-5">
      {/* Scanner Configuration & Manual Trigger */}
      <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h1 className="text-lg font-semibold text-slate-100">
              Multi-Exchange Research Scanner (15-Step Deterministic Pipeline)
            </h1>
            <p className="text-xs text-slate-400 mt-0.5">
              Manual on-demand scanning across Binance, Bybit, Bitget, and OKX. Excludes stablecoins, USD-pegged tokens, RWA tokens, UP/DOWN tokens, unverified contracts, and ambiguous mappings. Rejected and blocked candidates remain visible in the audit trail. Passing filters is NOT a guaranteed signal (signal_approved=false, execution_enabled=false).
            </p>
          </div>
          <div className="flex items-center gap-2 text-xs">
            <button
              type="button"
              onClick={() => setShowAdvanced((v) => !v)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-[#132038] hover:bg-[#1B2C4D] border border-[#243656] text-slate-200 rounded cursor-pointer"
            >
              <SlidersHorizontal className="w-3.5 h-3.5 text-teal-400" />
              {showAdvanced ? 'Hide Thresholds' : 'All Thresholds'}
            </button>
            <button
              type="button"
              onClick={resetDefaults}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-[#080E1A] hover:bg-[#132038] border border-[#1E2E4A] text-slate-400 hover:text-slate-200 rounded cursor-pointer"
              title="Reset to Master Prompt defaults ($1M-$50M, 4/4 exchanges, 1:3 RR, 8bps spread, 10bps slip, 5bps funding)"
            >
              <RotateCcw className="w-3.5 h-3.5" /> Defaults
            </button>
          </div>
        </div>

        <form onSubmit={handleRunScan} className="space-y-3 text-xs">
          {/* Exchange Universe Checkboxes */}
          <div className="flex flex-wrap items-center gap-3 pb-2 border-b border-[#1A2844]">
            <span className="text-slate-400 font-medium">Exchange Universe:</span>
            {SUPPORTED_EXCHANGES.map((ex) => {
              const checked = enabledExchanges.includes(ex);
              return (
                <label
                  key={ex}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded border cursor-pointer select-none ${
                    checked
                      ? 'bg-teal-500/10 border-teal-500/40 text-teal-300'
                      : 'bg-[#080E1A] border-[#1E2E4A] text-slate-500'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleExchange(ex)}
                    className="accent-teal-500"
                  />
                  <span className="uppercase font-medium">{ex}</span>
                </label>
              );
            })}
            <span className="ml-auto text-[11px] text-slate-500 font-mono">
              Mode: MANUAL_ON_DEMAND · Scheduled Jobs: DISABLED
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-7 gap-3 items-end">
            <div>
              <label className="block text-slate-400 mb-1">Min Market Cap (USD)</label>
              <input
                type="number"
                min={0}
                value={minMcap}
                onChange={(e) => setMinMcap(Number(e.target.value))}
                className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
              />
            </div>
            <div>
              <label className="block text-slate-400 mb-1">Max Market Cap (USD)</label>
              <input
                type="number"
                min={100000}
                value={maxMcap}
                onChange={(e) => setMaxMcap(Number(e.target.value))}
                className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
              />
            </div>
            <div>
              <label className="block text-slate-400 mb-1">Min Listings (of {enabledExchanges.length})</label>
              <select
                value={Math.min(minListings, enabledExchanges.length)}
                onChange={(e) => setMinListings(Number(e.target.value))}
                className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
              >
                {Array.from({ length: enabledExchanges.length }, (_, i) => enabledExchanges.length - i).map((n) => (
                  <option key={n} value={n}>
                    {n} of {enabledExchanges.length}{n === 4 ? ' (Default)' : ''}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-slate-400 mb-1">Primary Timeframe</label>
              <select
                value={timeframe}
                onChange={(e) => setTimeframe(e.target.value as PrimaryTimeframe)}
                className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
              >
                {PRIMARY_TIMEFRAMES.map((tf) => (
                  <option key={tf} value={tf}>
                    {tf}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-slate-400 mb-1">Preferred Exchange</label>
              <select
                value={preferredExchange}
                onChange={(e) => setPreferredExchange(e.target.value as ExchangeId)}
                className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
              >
                {enabledExchanges.map((ex) => (
                  <option key={ex} value={ex}>
                    {ex.toUpperCase()}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-slate-400 mb-1">Max Deep-Scan Batch</label>
              <input
                type="number"
                min={1}
                max={25}
                value={maxAssets}
                onChange={(e) => setMaxAssets(Number(e.target.value))}
                className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
              />
            </div>
            <button
              type="submit"
              disabled={loading}
              className="inline-flex items-center justify-center gap-1.5 px-4 py-1.5 bg-teal-600 hover:bg-teal-500 disabled:opacity-50 text-slate-950 font-semibold rounded cursor-pointer whitespace-nowrap"
            >
              <Radar className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              {loading ? 'Scanning...' : 'Run On-Demand Scan'}
            </button>
          </div>

          {showAdvanced && (
            <div className="pt-3 border-t border-[#1A2844] grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-3">
              <div>
                <label className="block text-slate-400 mb-1">Min R:R (1:1–1:5)</label>
                <input
                  type="number"
                  min={1}
                  max={5}
                  step={0.5}
                  value={rrReference}
                  onChange={(e) => setRrReference(Number(e.target.value))}
                  className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                />
              </div>
              <div>
                <label className="block text-slate-400 mb-1">Test Notional (USDT)</label>
                <input
                  type="number"
                  min={10}
                  value={testNotionalUsdt}
                  onChange={(e) => setTestNotionalUsdt(Number(e.target.value))}
                  className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                />
              </div>
              <div>
                <label className="block text-slate-400 mb-1">Max Spread (bps)</label>
                <input
                  type="number"
                  min={0.5}
                  step={0.5}
                  value={maxSpreadBps}
                  onChange={(e) => setMaxSpreadBps(Number(e.target.value))}
                  className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                />
              </div>
              <div>
                <label className="block text-slate-400 mb-1">Max Slippage (bps)</label>
                <input
                  type="number"
                  min={0.5}
                  step={0.5}
                  value={maxSlippageBps}
                  onChange={(e) => setMaxSlippageBps(Number(e.target.value))}
                  className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                />
              </div>
              <div>
                <label className="block text-slate-400 mb-1">Min Depth (USDT)</label>
                <input
                  type="number"
                  min={100}
                  step={500}
                  value={minVisibleDepthUsdt}
                  onChange={(e) => setMinVisibleDepthUsdt(Number(e.target.value))}
                  className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                />
              </div>
              <div>
                <label className="block text-slate-400 mb-1">Max Book Age (sec)</label>
                <input
                  type="number"
                  min={1}
                  max={60}
                  value={maxOrderBookAgeSec}
                  onChange={(e) => setMaxOrderBookAgeSec(Number(e.target.value))}
                  className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                />
              </div>
              <div>
                <label className="block text-slate-400 mb-1">Max Funding (bps)</label>
                <input
                  type="number"
                  min={0.5}
                  step={0.5}
                  value={maxAdverseFundingBps}
                  onChange={(e) => setMaxAdverseFundingBps(Number(e.target.value))}
                  className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                />
              </div>
            </div>
          )}
        </form>

        {actionMessage && (
          <div className="text-xs text-teal-300 bg-teal-950/35 border border-teal-500/35 rounded px-3 py-2">
            {actionMessage}
          </div>
        )}
      </div>

      {error && (
        <div className="bg-rose-950/40 border border-rose-500/40 text-rose-200 rounded p-3 text-xs">{error}</div>
      )}

      {/* Mode Switcher: Active Scan vs Candidate History */}
      <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="inline-flex bg-[#0C1425] border border-[#1E2E4A] rounded p-0.5">
          <button
            type="button"
            onClick={() => setActiveTab('ACTIVE')}
            className={`px-3 py-1.5 rounded cursor-pointer ${
              activeTab === 'ACTIVE' ? 'bg-teal-600 text-slate-950 font-semibold' : 'text-slate-400 hover:text-slate-100'
            }`}
          >
            Active Scan Audit ({displayedRun?.candidates.length ?? 0})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('AUTO_UNIVERSE')}
            className={`px-3 py-1.5 rounded cursor-pointer ${
              activeTab === 'AUTO_UNIVERSE' ? 'bg-teal-600 text-slate-950 font-semibold' : 'text-slate-400 hover:text-slate-100'
            }`}
          >
            Automated Profiles A &amp; B
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('HISTORY')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded cursor-pointer ${
              activeTab === 'HISTORY' ? 'bg-teal-600 text-slate-950 font-semibold' : 'text-slate-400 hover:text-slate-100'
            }`}
          >
            <History className="w-3.5 h-3.5" />
            Candidate History ({history.length} {history.length === 1 ? 'run' : 'runs'})
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter symbol..."
              className="pl-8 pr-3 py-1.5 bg-[#0C1425] border border-[#1E2E4A] rounded text-slate-100 w-44"
            />
          </div>
          <div className="inline-flex bg-[#0C1425] border border-[#1E2E4A] rounded p-0.5">
            {(['ALL', 'FILTERS_PASSED', 'BLOCKED', 'REJECTED'] as const).map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => setStatusFilter(s)}
                className={`px-2.5 py-1 rounded text-xs cursor-pointer ${
                  statusFilter === s ? 'bg-teal-600 text-slate-950 font-semibold' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {s.replace('_', ' ')}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* AUTOMATED PROFILES A & B VIEW (PHASE D) */}
      {activeTab === 'AUTO_UNIVERSE' && (
        <AutomatedUniversePanel
          settings={settings}
          onOpenAnalysis={onOpenAnalysis}
          onCompareAsset={onCompareAsset}
        />
      )}

      {/* ACTIVE SCAN VIEW */}
      {activeTab === 'ACTIVE' && displayedRun && (
        <>
          {displayedRun.errors.length > 0 && (
            <div className="bg-amber-950/30 border border-amber-500/35 text-amber-200 rounded p-3 text-xs space-y-1">
              <div className="font-semibold">Scanner Provider Warnings</div>
              {displayedRun.errors.map((err, i) => (
                <div key={i}>{err}</div>
              ))}
            </div>
          )}

          {/* Funnel Metrics */}
          <div className="grid grid-cols-2 sm:grid-cols-4 xl:grid-cols-8 gap-3 text-xs">
            <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3">
              <div className="text-slate-400">Discovered</div>
              <div className="mt-1 text-lg font-semibold tabular text-slate-100">{displayedRun.discoveredCount}</div>
            </div>
            <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3">
              <div className="flex items-center justify-between">
                <span className="text-slate-400">Excluded</span>
                {(displayedRun.excludedAssetsCount ?? 0) > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowExcluded((v) => !v)}
                    className="text-[10px] text-teal-400 hover:underline cursor-pointer"
                  >
                    {showExcluded ? 'Hide' : 'View'}
                  </button>
                )}
              </div>
              <div className="mt-1 text-lg font-semibold tabular text-slate-300">
                {displayedRun.excludedAssetsCount ?? 0}
              </div>
            </div>
            <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3">
              <div className="text-slate-400">MCap Eligible</div>
              <div className="mt-1 text-lg font-semibold tabular text-slate-100">{displayedRun.mcapEligibleCount}</div>
            </div>
            <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3">
              <div className="text-slate-400">Mapping Eligible</div>
              <div className="mt-1 text-lg font-semibold tabular text-slate-100">{displayedRun.mappingEligibleCount}</div>
            </div>
            <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3">
              <div className="text-slate-400">Deep Evaluated</div>
              <div className="mt-1 text-lg font-semibold tabular text-slate-100">{displayedRun.evaluatedCount}</div>
            </div>
            <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3">
              <div className="text-slate-400">Filters Passed</div>
              <div className="mt-1 text-lg font-semibold tabular text-emerald-400">{displayedRun.passedFiltersCount}</div>
            </div>
            <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3">
              <div className="text-slate-400">Blocked</div>
              <div className="mt-1 text-lg font-semibold tabular text-amber-400">{displayedRun.blockedCount}</div>
            </div>
            <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3">
              <div className="text-slate-400">Rejected</div>
              <div className="mt-1 text-lg font-semibold tabular text-rose-400">{displayedRun.rejectedCount}</div>
            </div>
          </div>

          {showExcluded && displayedRun.excludedSample && displayedRun.excludedSample.length > 0 && (
            <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3 text-xs space-y-2">
              <div className="font-semibold text-slate-200">
                Excluded Assets Sample ({displayedRun.excludedSample.length} of {displayedRun.excludedAssetsCount} — Stablecoins, USD-Pegged, RWA, UP/DOWN & Wrapped Derivatives)
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 max-h-44 overflow-y-auto">
                {displayedRun.excludedSample.map((ex, i) => (
                  <div key={`${ex.symbol}-${i}`} className="p-2 bg-[#080E1A] border border-[#1A2844] rounded">
                    <div className="font-medium text-slate-200">
                      {ex.symbol} <span className="text-slate-500">({ex.name})</span>
                    </div>
                    <div className="text-[11px] text-amber-300/90 mt-0.5">{ex.category}</div>
                    <div className="text-[10px] text-slate-500 mt-0.5">{ex.reasons.join('; ')}</div>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400 tabular">
            <div>
              Run <span className="text-slate-200 font-semibold">{displayedRun.runId}</span> · TF {displayedRun.config.primaryTimeframe} · MCap {formatUsdCompact(displayedRun.config.minMarketCapUsd)}–{formatUsdCompact(displayedRun.config.maxMarketCapUsd)} · Min {displayedRun.config.minExchangeListings} exchanges
            </div>
            <div>Completed {formatTimestamp(displayedRun.completedAt, settings.timezone)}</div>
          </div>

          {/* Candidate Table */}
          <div className="bg-[#0C1425] border border-[#1E2E4A] rounded overflow-hidden">
            {candidates.length === 0 ? (
              <div className="p-8 text-center text-sm text-slate-400">
                No candidates match the current filter in this scan run. If strict defaults ($1M–$50M market cap and 4-of-4 verified exchanges) yield zero deep-evaluated matches in top CoinGecko pages, widen the market cap band or lower min exchanges to inspect eligible perpetuals.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-[#1A2844] text-slate-400 text-left bg-[#0A1120]">
                      <th className="py-2.5 px-2.5 w-7"></th>
                      <th className="py-2.5 px-2.5 font-medium">Asset</th>
                      <th className="py-2.5 px-2.5 font-medium text-right">MCap</th>
                      <th className="py-2.5 px-2.5 font-medium">Exch</th>
                      <th className="py-2.5 px-2.5 font-medium">Side</th>
                      <th className="py-2.5 px-2.5 font-medium">MTF</th>
                      <th className="py-2.5 px-2.5 font-medium">Liq</th>
                      <th className="py-2.5 px-2.5 font-medium">Fund</th>
                      <th className="py-2.5 px-2.5 font-medium">Verify</th>
                      <th className="py-2.5 px-2.5 font-medium">Status</th>
                      <th className="py-2.5 px-2.5 font-medium">Primary Blocker / Reason</th>
                      <th className="py-2.5 px-2.5 font-medium text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#15223D]">
                    {candidates.map((c, idx) => {
                      const key = `${displayedRun.runId}:${c.canonicalAssetId}:${c.assetName}:${c.evaluatedExchange ?? 'none'}:${idx}`;
                      const expanded = expandedKey === key;
                      return (
                        <React.Fragment key={key}>
                          <tr className="hover:bg-[#111C33]">
                            <td className="py-2.5 px-2.5">
                              <button
                                type="button"
                                onClick={() => setExpandedKey(expanded ? null : key)}
                                aria-label="Toggle 15-step audit trail"
                                className="text-slate-400 hover:text-slate-100 cursor-pointer"
                              >
                                {expanded ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
                              </button>
                            </td>
                            <td className="py-2.5 px-2.5 whitespace-nowrap">
                              <div className="font-semibold text-slate-100">{c.canonicalAssetId}</div>
                              <div className="text-[11px] text-slate-500">
                                {c.evaluatedExchange ? `${c.evaluatedExchange.toUpperCase()} ${c.exchangeSymbol}` : c.assetName}
                              </div>
                            </td>
                            <td className="py-2.5 px-2.5 tabular text-right text-slate-200">
                              {formatUsdCompact(c.marketCapUsd)}
                            </td>
                            <td className="py-2.5 px-2.5 tabular text-slate-300">
                              {c.verifiedExchangeCount}/{displayedRun.config.enabledExchanges?.length ?? 4}
                            </td>
                            <td className="py-2.5 px-2.5">
                              <StatusBadge label={c.candidateDirection} />
                            </td>
                            <td className="py-2.5 px-2.5">
                              <StatusBadge label={c.mtfCheckStatus ?? c.mtfStatus} />
                            </td>
                            <td className="py-2.5 px-2.5"><StatusBadge label={c.liquidityStatus} /></td>
                            <td className="py-2.5 px-2.5"><StatusBadge label={c.fundingStatus} /></td>
                            <td className="py-2.5 px-2.5"><StatusBadge label={c.verificationStatus} /></td>
                            <td className="py-2.5 px-2.5"><StatusBadge label={c.overallStatus} /></td>
                            <td className="py-2.5 px-2.5 text-[11px] text-slate-400 max-w-[240px] truncate" title={c.blockingReasons.join(' | ')}>
                              {c.blockingReasons[0] ?? 'All deterministic checks passed (research only — not a signal)'}
                            </td>
                            <td className="py-2.5 px-2.5 text-right whitespace-nowrap space-x-1">
                              <button
                                type="button"
                                onClick={() => onCompareAsset(c.canonicalAssetId)}
                                title="Compare across 4 exchanges"
                                className="p-1.5 bg-[#132038] hover:bg-[#1B2C4D] border border-[#243656] text-slate-300 rounded cursor-pointer align-middle"
                              >
                                <GitCompare className="w-3.5 h-3.5" />
                              </button>
                              {c.evaluatedExchange && c.exchangeSymbol && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    onAddToWatchlist(
                                      c.evaluatedExchange!,
                                      c.exchangeSymbol!,
                                      c.canonicalAssetId,
                                      displayedRun.config.primaryTimeframe
                                    );
                                    setActionMessage(`Added ${c.exchangeSymbol} (${c.evaluatedExchange!.toUpperCase()}) to Watchlist.`);
                                  }}
                                  title="Add to Watchlist"
                                  className="p-1.5 bg-[#132038] hover:bg-[#1B2C4D] border border-[#243656] text-amber-400 rounded cursor-pointer align-middle"
                                >
                                  <Star className="w-3.5 h-3.5" />
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => {
                                  onSaveCandidateToJournal(c, displayedRun.config.primaryTimeframe);
                                  setActionMessage(`Saved ${c.canonicalAssetId} snapshot to Research Journal.`);
                                }}
                                title="Save snapshot to Research Journal"
                                className="p-1.5 bg-[#132038] hover:bg-[#1B2C4D] border border-[#243656] text-teal-400 rounded cursor-pointer align-middle"
                              >
                                <BookPlus className="w-3.5 h-3.5" />
                              </button>
                              {c.evaluatedExchange && c.exchangeSymbol && (
                                <button
                                  type="button"
                                  onClick={() => onOpenAnalysis(c.evaluatedExchange!, c.exchangeSymbol!)}
                                  className="px-2 py-1 text-[11px] bg-teal-600/20 hover:bg-teal-600/30 border border-teal-500/40 text-teal-300 rounded cursor-pointer align-middle"
                                >
                                  Lab
                                </button>
                              )}
                            </td>
                          </tr>
                          {expanded && (
                            <tr className="bg-[#080E1A]">
                              <td colSpan={12} className="p-4">
                                <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                                  <div>
                                    <div className="text-xs font-semibold text-slate-200 mb-2">
                                      15-Step Pipeline Audit Trace (signal_approved=false · execution_enabled=false)
                                    </div>
                                    <div className="space-y-1">
                                      {c.steps.map((st) => (
                                        <div key={st.step} className="flex items-center justify-between gap-2 text-[11px] py-1 border-b border-[#141F36]">
                                          <span className="text-slate-300">
                                            {st.step}. {st.name}: <span className="text-slate-400">{st.detail}</span>
                                          </span>
                                          <StatusBadge label={st.status} />
                                        </div>
                                      ))}
                                    </div>
                                  </div>
                                  <div className="space-y-3">
                                    <div className="text-xs font-semibold text-slate-200">
                                      Filter Telemetry & Reference Risk Geometry
                                    </div>
                                    <div className="grid grid-cols-2 gap-2 text-[11px] text-slate-300 tabular bg-[#0C1425] border border-[#1E2E4A] rounded p-3">
                                      <div><span className="text-slate-500">Market Price:</span> {formatPrice(c.marketPrice ?? null)}</div>
                                      <div><span className="text-slate-500">Verification ID:</span> {c.verificationId ?? 'Pre-filter'}</div>
                                      <div><span className="text-slate-500">Entry Ref:</span> {formatPrice(c.referenceEntry)}</div>
                                      <div><span className="text-slate-500">Stop Ref:</span> {formatPrice(c.stopLossReference)}</div>
                                      <div><span className="text-slate-500">Target Ref:</span> {formatPrice(c.targetReference)}</div>
                                      <div><span className="text-slate-500">R:R Ratio:</span> {c.riskRewardRatio ? `1:${formatNumber(c.riskRewardRatio, 2)}` : 'N/A'}</div>
                                      <div><span className="text-slate-500">Spread:</span> {formatBps(c.spreadBps ?? null)}</div>
                                      <div><span className="text-slate-500">Est. Slippage:</span> {formatBps(c.estimatedSlippageBps ?? null)}</div>
                                      <div><span className="text-slate-500">Adverse Funding:</span> {formatBps(c.adverseFundingCostBps ?? null)}</div>
                                      <div><span className="text-slate-500">Confluence:</span> {c.confluenceAligned !== null ? `${c.confluenceAligned}/6` : 'N/A'}</div>
                                    </div>
                                    <div>
                                      <div className="text-xs font-semibold text-slate-200 mb-1">
                                        Detailed Blocker & Rejection Explanations ({c.blockingReasons.length})
                                      </div>
                                      {c.blockingReasons.length === 0 ? (
                                        <div className="text-[11px] text-emerald-400">
                                          All deterministic research checks passed. Note: passing filters does NOT guarantee outcomes or authorize live execution.
                                        </div>
                                      ) : (
                                        <ul className="list-disc pl-4 text-[11px] text-rose-300 space-y-1 max-h-48 overflow-y-auto">
                                          {c.blockingReasons.map((r, i) => (
                                            <li key={i}>{r}</li>
                                          ))}
                                        </ul>
                                      )}
                                    </div>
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
        </>
      )}

      {activeTab === 'ACTIVE' && !displayedRun && (
        <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-8 text-center text-sm text-slate-400">
          No scan has been executed yet. Configure your thresholds above and click "Run On-Demand Scan" to start the 15-step research pipeline.
        </div>
      )}

      {/* CANDIDATE HISTORY VIEW */}
      {activeTab === 'HISTORY' && (
        <div className="space-y-5">
          {/* Past Scan Runs */}
          <div className="bg-[#0C1425] border border-[#1E2E4A] rounded overflow-hidden">
            <div className="px-4 py-3 border-b border-[#1A2844] flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-slate-100">Recorded Scanner Runs</h2>
                <p className="text-[11px] text-slate-400">
                  Persisted in server session memory and browser-local storage. Select any past run to inspect its full 15-step audit trail.
                </p>
              </div>
              <span className="text-[11px] text-amber-300 font-mono">Storage: Session + Browser-Local</span>
            </div>
            {history.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-400">
                No historical scan runs recorded yet. Execute an on-demand scan to begin recording candidate history.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-[#1A2844] text-slate-400 text-left bg-[#0A1120]">
                      <th className="py-2 px-3 font-medium">Run ID</th>
                      <th className="py-2 px-3 font-medium">Completed</th>
                      <th className="py-2 px-3 font-medium">TF / MCap Band</th>
                      <th className="py-2 px-3 font-medium text-right">Evaluated</th>
                      <th className="py-2 px-3 font-medium text-right">Passed</th>
                      <th className="py-2 px-3 font-medium text-right">Blocked</th>
                      <th className="py-2 px-3 font-medium text-right">Rejected</th>
                      <th className="py-2 px-3 font-medium text-right">Inspect</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#15223D]">
                    {history.map((run) => (
                      <tr key={run.runId} className="hover:bg-[#111C33]">
                        <td className="py-2 px-3 font-mono text-slate-200">{run.runId}</td>
                        <td className="py-2 px-3 tabular text-slate-400">{formatTimestamp(run.completedAt, settings.timezone)}</td>
                        <td className="py-2 px-3 tabular text-slate-300">
                          {run.config.primaryTimeframe} · {formatUsdCompact(run.config.minMarketCapUsd)}–{formatUsdCompact(run.config.maxMarketCapUsd)} · min {run.config.minExchangeListings}/4
                        </td>
                        <td className="py-2 px-3 tabular text-right text-slate-200">{run.evaluatedCount}</td>
                        <td className="py-2 px-3 tabular text-right text-emerald-400 font-semibold">{run.passedFiltersCount}</td>
                        <td className="py-2 px-3 tabular text-right text-amber-400">{run.blockedCount}</td>
                        <td className="py-2 px-3 tabular text-right text-rose-400">{run.rejectedCount}</td>
                        <td className="py-2 px-3 text-right">
                          <button
                            type="button"
                            onClick={() => {
                              setSelectedRunId(run.runId);
                              setActiveTab('ACTIVE');
                            }}
                            className="px-2.5 py-1 text-[11px] bg-teal-600/20 hover:bg-teal-600/30 border border-teal-500/40 text-teal-300 rounded cursor-pointer"
                          >
                            Load Run
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Historical Candidate Log */}
          <div className="bg-[#0C1425] border border-[#1E2E4A] rounded overflow-hidden">
            <div className="px-4 py-3 border-b border-[#1A2844]">
              <h2 className="text-sm font-semibold text-slate-100">
                Candidate History Log ({historicalCandidateRows.length} snapshots)
              </h2>
              <p className="text-[11px] text-slate-400">
                Chronological record of all evaluated and rejected candidates across recent scans. Historical snapshots are never hidden or promoted to trade approvals.
              </p>
            </div>
            {historicalCandidateRows.length === 0 ? (
              <div className="p-6 text-center text-xs text-slate-400">
                No historical candidates match your current filter.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-[#1A2844] text-slate-400 text-left bg-[#0A1120]">
                      <th className="py-2 px-3 font-medium">Timestamp</th>
                      <th className="py-2 px-3 font-medium">Asset / Exchange</th>
                      <th className="py-2 px-3 font-medium">TF</th>
                      <th className="py-2 px-3 font-medium">Side</th>
                      <th className="py-2 px-3 font-medium">Verifier</th>
                      <th className="py-2 px-3 font-medium">Status</th>
                      <th className="py-2 px-3 font-medium">Blocker / Summary</th>
                      <th className="py-2 px-3 font-medium text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#15223D]">
                    {historicalCandidateRows.map((row, idx) => (
                      <tr key={`${row.runId}-${row.candidate.canonicalAssetId}-${idx}`} className="hover:bg-[#111C33]">
                        <td className="py-2 px-3 tabular text-slate-400 whitespace-nowrap">
                          {formatTimestamp(row.candidate.evaluatedAt, settings.timezone)}
                        </td>
                        <td className="py-2 px-3 whitespace-nowrap">
                          <span className="font-semibold text-slate-100">{row.candidate.canonicalAssetId}</span>
                          <span className="text-slate-500 ml-1">
                            {row.candidate.evaluatedExchange ? `· ${row.candidate.evaluatedExchange.toUpperCase()}` : '· Unmapped'}
                          </span>
                        </td>
                        <td className="py-2 px-3 tabular text-slate-300">{row.timeframe}</td>
                        <td className="py-2 px-3"><StatusBadge label={row.candidate.candidateDirection} /></td>
                        <td className="py-2 px-3"><StatusBadge label={row.candidate.verificationStatus} /></td>
                        <td className="py-2 px-3"><StatusBadge label={row.candidate.overallStatus} /></td>
                        <td className="py-2 px-3 text-[11px] text-slate-400 max-w-xs truncate" title={row.candidate.blockingReasons.join(' | ')}>
                          {row.candidate.blockingReasons[0] ?? 'Filters passed (research only)'}
                        </td>
                        <td className="py-2 px-3 text-right whitespace-nowrap space-x-1">
                          <button
                            type="button"
                            onClick={() => onCompareAsset(row.candidate.canonicalAssetId)}
                            className="px-2 py-1 text-[11px] bg-[#132038] hover:bg-[#1B2C4D] border border-[#243656] text-slate-200 rounded cursor-pointer"
                          >
                            Compare
                          </button>
                          {row.candidate.evaluatedExchange && row.candidate.exchangeSymbol && (
                            <button
                              type="button"
                              onClick={() => onOpenAnalysis(row.candidate.evaluatedExchange!, row.candidate.exchangeSymbol!)}
                              className="px-2 py-1 text-[11px] bg-teal-600/20 hover:bg-teal-600/30 border border-teal-500/40 text-teal-300 rounded cursor-pointer"
                            >
                              Lab
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

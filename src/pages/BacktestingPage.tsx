import React, { useState } from 'react';
import { Database, Download, History, LineChart, Trash2 } from 'lucide-react';
import { StatusBadge } from '../components/StatusBadge.tsx';
import {
  SUPPORTED_EXCHANGES,
  type BacktestConfig,
  type BacktestResult,
  type ExchangeId,
  type HistoricalDatasetSummary,
  type Timeframe,
  type UserSettings,
} from '../types/market.ts';
import { api } from '../utils/api.ts';
import { formatNumber, formatPct, formatPrice, formatTimestamp } from '../utils/format.ts';

interface BacktestingPageProps {
  lastResult: BacktestResult | null;
  backtestHistory: BacktestResult[];
  historicalDatasets: HistoricalDatasetSummary[];
  settings: UserSettings;
  onResult: (res: BacktestResult) => void;
  onSelectHistoryRun: (res: BacktestResult) => void;
  onRefreshDatasets: () => Promise<void>;
}

const TIMEFRAMES: Timeframe[] = ['5m', '15m', '1h', '4h', '1d'];

export const BacktestingPage: React.FC<BacktestingPageProps> = ({
  lastResult,
  backtestHistory,
  historicalDatasets,
  settings,
  onResult,
  onSelectHistoryRun,
  onRefreshDatasets,
}) => {
  const [config, setConfig] = useState<BacktestConfig>({
    exchange: 'bybit',
    exchangeSymbol: 'BTCUSDT',
    timeframe: '1h',
    dataSource: 'SYNC_AND_STORE',
    startTime: null,
    endTime: null,
    initialCapitalUsdt: 10000,
    riskPerTradePct: 1,
    riskRewardRatio: settings.riskRewardReference,
    feeBpsPerSide: 5,
    spreadBps: 4,
    slippageBps: 5,
    fundingBpsPer8h: 1,
    mode: 'WALK_FORWARD',
    inSampleRatio: 0.7,
    walkForwardWindowsCount: 3,
  });

  // Historical Sync Controls
  const [syncExchange, setSyncExchange] = useState<ExchangeId>('bybit');
  const [syncSymbol, setSyncSymbol] = useState('BTCUSDT');
  const [syncTimeframe, setSyncTimeframe] = useState<Timeframe>('1h');
  const [syncLimit, setSyncLimit] = useState(500);
  const [syncing, setSyncing] = useState(false);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);

  // Optional date range inputs (ISO YYYY-MM-DDTHH:mm)
  const [startDateInput, setStartDateInput] = useState('');
  const [endDateInput, setEndDateInput] = useState('');

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeView, setActiveView] = useState<'SIMULATOR' | 'HISTORY'>('SIMULATOR');

  const handleSyncDataset = async (e: React.FormEvent) => {
    e.preventDefault();
    setSyncing(true);
    setSyncError(null);
    setSyncNotice(null);
    try {
      const res = await api.syncHistoricalDataset(settings.apiBaseUrl, {
        exchange: syncExchange,
        exchangeSymbol: syncSymbol.trim().toUpperCase(),
        timeframe: syncTimeframe,
        limit: syncLimit,
      });
      await onRefreshDatasets();
      setSyncNotice(
        `Synced ${res.summary.exchange.toUpperCase()} ${res.summary.exchangeSymbol} (${res.summary.timeframe}): ${res.summary.candleCount} total stored closed candles (+${res.addedCount} new, ${res.droppedInvalidOrFormingCount} forming/invalid excluded, ${res.summary.gapCount} gaps).`
      );
      setConfig((prev) => ({
        ...prev,
        exchange: res.summary.exchange,
        exchangeSymbol: res.summary.exchangeSymbol,
        timeframe: res.summary.timeframe,
      }));
    } catch (err: unknown) {
      setSyncError(err instanceof Error ? err.message : 'Historical dataset sync failed');
    } finally {
      setSyncing(false);
    }
  };

  const handleDeleteDataset = async (ds: HistoricalDatasetSummary) => {
    try {
      await api.deleteHistoricalDataset(settings.apiBaseUrl, ds.exchange, ds.exchangeSymbol, ds.timeframe);
      await onRefreshDatasets();
    } catch {
      // ignore
    }
  };

  const handleRun = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      const startTime = startDateInput ? Date.parse(startDateInput) : null;
      const endTime = endDateInput ? Date.parse(endDateInput) : null;
      const payload: BacktestConfig = {
        ...config,
        startTime: startTime && Number.isFinite(startTime) ? startTime : null,
        endTime: endTime && Number.isFinite(endTime) ? endTime : null,
      };
      const res = await api.runBacktest(settings.apiBaseUrl, payload);
      onResult(res);
      setActiveView('SIMULATOR');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Backtest failed');
    } finally {
      setLoading(false);
    }
  };

  const renderEquityAndDrawdownChart = (curve: BacktestResult['equityCurve']) => {
    if (curve.length < 2) {
      return <div className="text-xs text-slate-500 p-4">Not enough closed trades to plot an equity curve.</div>;
    }
    const w = 800;
    const h = 210;
    const pad = 26;
    const vals = curve.map((p) => p.equity);
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    const span = Math.max(max - min, 1);

    const eqPts = curve
      .map((pt, i) => {
        const x = pad + (i / (curve.length - 1)) * (w - pad * 2);
        const y = pad + ((max - pt.equity) / span) * (h - pad * 2 - 24);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');

    const maxDd = Math.max(...curve.map((p) => p.drawdownPct ?? 0), 1);
    const ddArea = curve
      .map((pt, i) => {
        const x = pad + (i / (curve.length - 1)) * (w - pad * 2);
        const ddY = h - 18 - ((pt.drawdownPct ?? 0) / maxDd) * 28;
        return `${x.toFixed(1)},${ddY.toFixed(1)}`;
      })
      .join(' ');

    return (
      <svg viewBox={`0 0 ${w} ${h}`} className="w-full h-52 bg-[#080E1A] border border-[#1A2844] rounded">
        <line x1={pad} x2={w - pad} y1={pad} y2={pad} stroke="#15223D" />
        <line x1={pad} x2={w - pad} y1={h - 46} y2={h - 46} stroke="#15223D" />
        <polyline fill="none" stroke="#14B8A6" strokeWidth={2} points={eqPts} />
        <polyline fill="none" stroke="#FB7185" strokeWidth={1.25} strokeOpacity={0.75} points={ddArea} />
        <text x={pad} y={15} fill="#94A3B8" fontSize="10" fontFamily="IBM Plex Mono, monospace">
          Equity Max: ${max.toFixed(2)} | Min: ${min.toFixed(2)}
        </text>
        <text x={w - pad - 150} y={15} fill="#FB7185" fontSize="10" fontFamily="IBM Plex Mono, monospace">
          Max DD: {maxDd.toFixed(2)}%
        </text>
      </svg>
    );
  };

  return (
    <div className="space-y-5">
      {/* Header + View Switcher */}
      <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold text-slate-100">
            Persistent Historical Storage & Zero-Look-Ahead Backtesting
          </h1>
          <p className="text-xs text-slate-400 mt-0.5">
            Stores verified completed OHLCV candles durably on disk without fabricating missing bars. Runs causal In-Sample, Out-of-Sample, and rolling Walk-Forward simulations with full fee, spread, slippage, and 8h funding deductions.
          </p>
        </div>
        <div className="inline-flex rounded border border-[#1E2E4A] bg-[#080E1A] p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setActiveView('SIMULATOR')}
            className={`px-3 py-1 rounded cursor-pointer ${
              activeView === 'SIMULATOR' ? 'bg-teal-600 text-slate-950 font-semibold' : 'text-slate-300'
            }`}
          >
            Storage & Simulator
          </button>
          <button
            type="button"
            onClick={() => setActiveView('HISTORY')}
            className={`inline-flex items-center gap-1 px-3 py-1 rounded cursor-pointer ${
              activeView === 'HISTORY' ? 'bg-teal-600 text-slate-950 font-semibold' : 'text-slate-300'
            }`}
          >
            <History className="w-3.5 h-3.5" /> Run History ({backtestHistory.length})
          </button>
        </div>
      </div>

      {/* Step 1: Persistent Historical Market-Data Storage Panel */}
      <section className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Database className="w-4 h-4 text-teal-400" />
            <h2 className="text-sm font-semibold text-slate-100">
              Persistent Historical Market-Data Archive ({historicalDatasets.length} Datasets)
            </h2>
          </div>
          <span className="text-[11px] font-mono text-teal-300">SERVER_PERSISTENT · Closed Candles Only</span>
        </div>

        <form onSubmit={handleSyncDataset} className="grid grid-cols-2 sm:grid-cols-5 gap-3 text-xs items-end">
          <div>
            <label className="block text-slate-400 mb-1">Exchange</label>
            <select
              value={syncExchange}
              onChange={(e) => {
                const ex = e.target.value as ExchangeId;
                setSyncExchange(ex);
                setSyncSymbol(ex === 'okx' ? 'BTC-USDT-SWAP' : 'BTCUSDT');
              }}
              className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
            >
              {SUPPORTED_EXCHANGES.map((ex) => (
                <option key={ex} value={ex}>
                  {ex.toUpperCase()}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-slate-400 mb-1">Futures Symbol</label>
            <input
              type="text"
              value={syncSymbol}
              onChange={(e) => setSyncSymbol(e.target.value.toUpperCase())}
              className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
            />
          </div>
          <div>
            <label className="block text-slate-400 mb-1">Timeframe</label>
            <select
              value={syncTimeframe}
              onChange={(e) => setSyncTimeframe(e.target.value as Timeframe)}
              className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
            >
              {TIMEFRAMES.map((tf) => (
                <option key={tf} value={tf}>
                  {tf}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-slate-400 mb-1">Fetch Depth (Bars)</label>
            <select
              value={syncLimit}
              onChange={(e) => setSyncLimit(Number(e.target.value))}
              className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
            >
              <option value={200}>200 Bars</option>
              <option value={300}>300 Bars</option>
              <option value={500}>500 Bars</option>
              <option value={1000}>1,000 Bars (Binance/Bybit)</option>
            </select>
          </div>
          <button
            type="submit"
            disabled={syncing}
            className="inline-flex items-center justify-center gap-1.5 px-3.5 py-1.5 bg-[#15223D] hover:bg-[#1E2E4A] border border-teal-500/40 text-teal-300 font-semibold rounded cursor-pointer disabled:opacity-50"
          >
            <Download className="w-3.5 h-3.5" />
            {syncing ? 'Syncing...' : 'Sync & Persist Candles'}
          </button>
        </form>

        {syncNotice && (
          <div className="text-xs text-emerald-300 bg-emerald-950/30 border border-emerald-500/30 rounded px-3 py-2">
            {syncNotice}
          </div>
        )}
        {syncError && (
          <div className="text-xs text-rose-300 bg-rose-950/35 border border-rose-500/40 rounded px-3 py-2">
            {syncError}
          </div>
        )}

        {historicalDatasets.length === 0 ? (
          <div className="text-xs text-slate-500 bg-[#080E1A] border border-[#1A2844] rounded p-3">
            No historical candle archives stored yet. Sync an instrument above or run a backtest with &quot;Sync Latest &amp; Persist&quot;.
          </div>
        ) : (
          <div className="overflow-x-auto border border-[#1A2844] rounded">
            <table className="w-full text-xs">
              <thead>
                <tr className="bg-[#0A1120] border-b border-[#1A2844] text-slate-400 text-left">
                  <th className="py-2 px-3">Dataset</th>
                  <th className="py-2 px-3 text-right">Closed Candles</th>
                  <th className="py-2 px-3">Coverage Range</th>
                  <th className="py-2 px-3 text-right">Gaps</th>
                  <th className="py-2 px-3">Last Synced</th>
                  <th className="py-2 px-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#15223D] tabular">
                {historicalDatasets.map((ds) => (
                  <tr key={ds.datasetId} className="hover:bg-[#111C33]">
                    <td className="py-2 px-3 font-semibold text-slate-100 whitespace-nowrap">
                      {ds.exchange.toUpperCase()} · {ds.exchangeSymbol} ({ds.timeframe})
                    </td>
                    <td className="py-2 px-3 text-right text-teal-300 font-semibold">{ds.candleCount}</td>
                    <td className="py-2 px-3 text-slate-400 whitespace-nowrap">
                      {formatTimestamp(ds.firstOpenTime, settings.timezone)} →{' '}
                      {formatTimestamp(ds.lastCloseTime, settings.timezone)}
                    </td>
                    <td className="py-2 px-3 text-right">
                      {ds.gapCount === 0 ? (
                        <span className="text-emerald-400">0</span>
                      ) : (
                        <span className="text-amber-300">
                          {ds.gapCount} ({ds.missingIntervals} bars)
                        </span>
                      )}
                    </td>
                    <td className="py-2 px-3 text-slate-400 whitespace-nowrap">
                      {formatTimestamp(ds.lastSyncedAt, settings.timezone)}
                    </td>
                    <td className="py-2 px-3 text-right whitespace-nowrap space-x-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          setConfig((p) => ({
                            ...p,
                            exchange: ds.exchange,
                            exchangeSymbol: ds.exchangeSymbol,
                            timeframe: ds.timeframe,
                            dataSource: 'PERSISTENT_STORE',
                          }))
                        }
                        className="px-2 py-1 text-[11px] bg-teal-600/20 hover:bg-teal-600/30 border border-teal-500/40 text-teal-300 rounded cursor-pointer"
                      >
                        Use in Backtest
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeleteDataset(ds)}
                        className="p-1 text-slate-500 hover:text-rose-400 cursor-pointer align-middle"
                        title="Delete stored dataset"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {activeView === 'HISTORY' ? (
        <section className="bg-[#0C1425] border border-[#1E2E4A] rounded overflow-hidden">
          <div className="px-4 py-3 border-b border-[#1A2844] text-sm font-semibold text-slate-100">
            Persisted Backtest Run History ({backtestHistory.length})
          </div>
          {backtestHistory.length === 0 ? (
            <div className="p-6 text-xs text-slate-400">No completed backtests stored yet.</div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="bg-[#0A1120] border-b border-[#1A2844] text-slate-400 text-left">
                    <th className="py-2.5 px-3">Run ID / Time</th>
                    <th className="py-2.5 px-3">Instrument</th>
                    <th className="py-2.5 px-3">Mode</th>
                    <th className="py-2.5 px-3 text-right">Candles</th>
                    <th className="py-2.5 px-3 text-right">Trades</th>
                    <th className="py-2.5 px-3 text-right">Net Return</th>
                    <th className="py-2.5 px-3 text-right">Max DD</th>
                    <th className="py-2.5 px-3 text-right">Profit Factor</th>
                    <th className="py-2.5 px-3 text-right">Expectancy</th>
                    <th className="py-2.5 px-3 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#15223D] tabular">
                  {backtestHistory.map((run) => (
                    <tr key={run.runId} className="hover:bg-[#111C33]">
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <div className="font-semibold text-slate-200">{run.runId}</div>
                        <div className="text-[10px] text-slate-500">
                          {formatTimestamp(run.evaluatedAt, settings.timezone)}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-slate-200 whitespace-nowrap">
                        {run.config.exchange.toUpperCase()} {run.config.exchangeSymbol} ({run.config.timeframe})
                      </td>
                      <td className="py-2.5 px-3">
                        <StatusBadge label={run.config.mode} tone="neutral" />
                      </td>
                      <td className="py-2.5 px-3 text-right text-slate-300">{run.candlesUsed}</td>
                      <td className="py-2.5 px-3 text-right text-slate-200">{run.overall.tradeCount}</td>
                      <td
                        className={`py-2.5 px-3 text-right font-semibold ${
                          run.overall.totalNetReturnPct >= 0 ? 'text-emerald-400' : 'text-rose-400'
                        }`}
                      >
                        {formatPct(run.overall.totalNetReturnPct)}
                      </td>
                      <td className="py-2.5 px-3 text-right text-rose-400">
                        {formatNumber(run.overall.maxDrawdownPct, 2)}%
                      </td>
                      <td className="py-2.5 px-3 text-right text-slate-200">
                        {run.overall.profitFactor !== null ? formatNumber(run.overall.profitFactor, 2) : 'N/A'}
                      </td>
                      <td className="py-2.5 px-3 text-right text-slate-200">
                        {run.overall.expectancyUsdt !== null ? `$${formatNumber(run.overall.expectancyUsdt, 2)}` : 'N/A'}
                      </td>
                      <td className="py-2.5 px-3 text-right">
                        <button
                          type="button"
                          onClick={() => {
                            onSelectHistoryRun(run);
                            setActiveView('SIMULATOR');
                          }}
                          className="px-2.5 py-1 text-[11px] bg-teal-600/20 border border-teal-500/40 text-teal-300 rounded cursor-pointer"
                        >
                          Inspect
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : (
        <>
          {/* Step 2: Backtest Configuration Form */}
          <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-4">
            <h2 className="text-sm font-semibold text-slate-100">Simulation Parameters</h2>
            <form onSubmit={handleRun} className="space-y-3 text-xs">
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 items-end">
                <div>
                  <label className="block text-slate-400 mb-1">Exchange</label>
                  <select
                    value={config.exchange}
                    onChange={(e) => {
                      const ex = e.target.value as ExchangeId;
                      setConfig((prev) => ({
                        ...prev,
                        exchange: ex,
                        exchangeSymbol: ex === 'okx' ? 'BTC-USDT-SWAP' : 'BTCUSDT',
                      }));
                    }}
                    className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
                  >
                    {SUPPORTED_EXCHANGES.map((ex) => (
                      <option key={ex} value={ex}>
                        {ex.toUpperCase()}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">Symbol</label>
                  <input
                    type="text"
                    value={config.exchangeSymbol}
                    onChange={(e) => setConfig((p) => ({ ...p, exchangeSymbol: e.target.value.toUpperCase() }))}
                    className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                  />
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">Timeframe</label>
                  <select
                    value={config.timeframe}
                    onChange={(e) => setConfig((p) => ({ ...p, timeframe: e.target.value as Timeframe }))}
                    className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
                  >
                    {TIMEFRAMES.map((tf) => (
                      <option key={tf} value={tf}>
                        {tf}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">Data Source</label>
                  <select
                    value={config.dataSource ?? 'SYNC_AND_STORE'}
                    onChange={(e) =>
                      setConfig((p) => ({
                        ...p,
                        dataSource: e.target.value as BacktestConfig['dataSource'],
                      }))
                    }
                    className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
                  >
                    <option value="SYNC_AND_STORE">Sync Latest &amp; Persist</option>
                    <option value="PERSISTENT_STORE">Stored Archive Only</option>
                  </select>
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">Validation Mode</label>
                  <select
                    value={config.mode}
                    onChange={(e) => setConfig((p) => ({ ...p, mode: e.target.value as BacktestConfig['mode'] }))}
                    className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
                  >
                    <option value="IN_SAMPLE">Full Sample (Causal)</option>
                    <option value="OUT_OF_SAMPLE">In-Sample / Out-of-Sample</option>
                    <option value="WALK_FORWARD">Walk-Forward (Rolling Train→Test)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">
                    {config.mode === 'WALK_FORWARD' ? 'WF Windows (2–5)' : 'In-Sample Ratio'}
                  </label>
                  {config.mode === 'WALK_FORWARD' ? (
                    <select
                      value={config.walkForwardWindowsCount ?? 3}
                      onChange={(e) =>
                        setConfig((p) => ({ ...p, walkForwardWindowsCount: Number(e.target.value) }))
                      }
                      className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                    >
                      <option value={2}>2 Folds</option>
                      <option value={3}>3 Folds</option>
                      <option value={4}>4 Folds</option>
                      <option value={5}>5 Folds</option>
                    </select>
                  ) : (
                    <input
                      type="number"
                      step="0.05"
                      min={0.5}
                      max={0.85}
                      value={config.inSampleRatio}
                      onChange={(e) => setConfig((p) => ({ ...p, inSampleRatio: Number(e.target.value) }))}
                      className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                    />
                  )}
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-3 items-end">
                <div>
                  <label className="block text-slate-400 mb-1">Capital (USDT)</label>
                  <input
                    type="number"
                    min={100}
                    value={config.initialCapitalUsdt}
                    onChange={(e) => setConfig((p) => ({ ...p, initialCapitalUsdt: Number(e.target.value) }))}
                    className="w-full px-2 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                  />
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">Risk / Trade %</label>
                  <input
                    type="number"
                    step="0.1"
                    min={0.1}
                    max={10}
                    value={config.riskPerTradePct}
                    onChange={(e) => setConfig((p) => ({ ...p, riskPerTradePct: Number(e.target.value) }))}
                    className="w-full px-2 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                  />
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">Base RR (1:X)</label>
                  <input
                    type="number"
                    step="0.5"
                    min={1}
                    max={5}
                    value={config.riskRewardRatio}
                    onChange={(e) => setConfig((p) => ({ ...p, riskRewardRatio: Number(e.target.value) }))}
                    className="w-full px-2 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                  />
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">Fee bps/side</label>
                  <input
                    type="number"
                    step="0.5"
                    value={config.feeBpsPerSide}
                    onChange={(e) => setConfig((p) => ({ ...p, feeBpsPerSide: Number(e.target.value) }))}
                    className="w-full px-2 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                  />
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">Spread bps</label>
                  <input
                    type="number"
                    step="0.5"
                    value={config.spreadBps}
                    onChange={(e) => setConfig((p) => ({ ...p, spreadBps: Number(e.target.value) }))}
                    className="w-full px-2 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                  />
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">Slippage bps</label>
                  <input
                    type="number"
                    step="0.5"
                    value={config.slippageBps}
                    onChange={(e) => setConfig((p) => ({ ...p, slippageBps: Number(e.target.value) }))}
                    className="w-full px-2 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                  />
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">Funding bps/8h</label>
                  <input
                    type="number"
                    step="0.5"
                    value={config.fundingBpsPer8h}
                    onChange={(e) => setConfig((p) => ({ ...p, fundingBpsPer8h: Number(e.target.value) }))}
                    className="w-full px-2 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
                  />
                </div>
                <button
                  type="submit"
                  disabled={loading}
                  className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 bg-teal-600 hover:bg-teal-500 disabled:opacity-50 text-slate-950 font-semibold rounded cursor-pointer"
                >
                  <LineChart className="w-3.5 h-3.5" />
                  {loading ? 'Running...' : 'Run Backtest'}
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                <div>
                  <label className="block text-slate-500 mb-1 text-[11px]">Optional Start Date Filter (UTC)</label>
                  <input
                    type="datetime-local"
                    value={startDateInput}
                    onChange={(e) => setStartDateInput(e.target.value)}
                    className="w-full px-2.5 py-1 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-200 tabular"
                  />
                </div>
                <div>
                  <label className="block text-slate-500 mb-1 text-[11px]">Optional End Date Filter (UTC)</label>
                  <input
                    type="datetime-local"
                    value={endDateInput}
                    onChange={(e) => setEndDateInput(e.target.value)}
                    className="w-full px-2.5 py-1 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-200 tabular"
                  />
                </div>
              </div>
            </form>
          </div>

          {error && (
            <div className="bg-rose-950/40 border border-rose-500/40 text-rose-200 rounded p-3 text-xs">{error}</div>
          )}

          {lastResult && (
            <div className="space-y-5">
              {lastResult.status === 'BLOCKED' ? (
                <div className="bg-rose-950/35 border border-rose-500/40 rounded p-4 text-xs text-rose-200 space-y-1">
                  <div className="font-semibold text-sm">Backtest Blocked — Incomplete or Missing Historical Data</div>
                  {lastResult.blockingReasons.map((r, i) => (
                    <div key={i}>• {r}</div>
                  ))}
                </div>
              ) : (
                <>
                  {/* Run Metadata Strip */}
                  <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 text-xs flex flex-wrap items-center justify-between gap-2">
                    <div className="space-y-0.5">
                      <div className="font-semibold text-slate-100">
                        {lastResult.runId} · {lastResult.config.exchange.toUpperCase()} {lastResult.config.exchangeSymbol} (
                        {lastResult.config.timeframe}) · {lastResult.candlesUsed} Closed Candles ({lastResult.config.mode})
                      </div>
                      <div className="text-slate-400 tabular">
                        Range: {formatTimestamp(lastResult.startTimestamp, settings.timezone)} →{' '}
                        {formatTimestamp(lastResult.endTimestamp, settings.timezone)} · Source: {lastResult.dataSource} ·
                        Archive Gaps: {lastResult.datasetGapCount}
                      </div>
                      {lastResult.rangeRestrictionNote && (
                        <div className="text-amber-300">{lastResult.rangeRestrictionNote}</div>
                      )}
                    </div>
                    <StatusBadge label={lastResult.status} />
                  </div>

                  {/* Primary KPI Grid */}
                  <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-8 gap-3 text-xs">
                    <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3">
                      <div className="text-slate-400">Trades (W/L)</div>
                      <div className="mt-1 text-base font-semibold tabular text-slate-100">
                        {lastResult.overall.tradeCount}{' '}
                        <span className="text-[11px] text-slate-400">
                          ({lastResult.overall.winningTrades}/{lastResult.overall.losingTrades})
                        </span>
                      </div>
                    </div>
                    <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3">
                      <div className="text-slate-400">Net Return</div>
                      <div
                        className={`mt-1 text-base font-semibold tabular ${
                          lastResult.overall.totalNetReturnPct >= 0 ? 'text-emerald-400' : 'text-rose-400'
                        }`}
                      >
                        {formatPct(lastResult.overall.totalNetReturnPct)}
                      </div>
                    </div>
                    <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3">
                      <div className="text-slate-400">Max Drawdown</div>
                      <div className="mt-1 text-base font-semibold tabular text-rose-400">
                        {formatNumber(lastResult.overall.maxDrawdownPct, 2)}%
                      </div>
                      <div className="text-[10px] text-slate-500 tabular">
                        ${formatNumber(lastResult.overall.maxDrawdownUsdt, 2)}
                      </div>
                    </div>
                    <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3">
                      <div className="text-slate-400">Profit Factor</div>
                      <div className="mt-1 text-base font-semibold tabular text-slate-100">
                        {lastResult.overall.profitFactor !== null ? formatNumber(lastResult.overall.profitFactor, 2) : 'N/A'}
                      </div>
                    </div>
                    <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3">
                      <div className="text-slate-400">Expectancy</div>
                      <div className="mt-1 text-base font-semibold tabular text-slate-100">
                        {lastResult.overall.expectancyUsdt !== null
                          ? `$${formatNumber(lastResult.overall.expectancyUsdt, 2)}`
                          : 'N/A'}
                      </div>
                      <div className="text-[10px] text-slate-500 tabular">
                        {lastResult.overall.expectancyR !== null
                          ? `${formatNumber(lastResult.overall.expectancyR, 2)}R`
                          : '—'}
                      </div>
                    </div>
                    <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3">
                      <div className="text-slate-400">Win Rate / W:L</div>
                      <div className="mt-1 text-base font-semibold tabular text-slate-100">
                        {lastResult.overall.winRatePct !== null ? `${lastResult.overall.winRatePct.toFixed(1)}%` : 'N/A'}
                      </div>
                      <div className="text-[10px] text-slate-500 tabular">
                        W:L {lastResult.overall.winLossRatio !== null ? formatNumber(lastResult.overall.winLossRatio, 2) : 'N/A'}
                      </div>
                    </div>
                    <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3">
                      <div className="text-slate-400">Avg Hold</div>
                      <div className="mt-1 text-base font-semibold tabular text-slate-100">
                        {lastResult.overall.averageHoldingBars !== null
                          ? `${formatNumber(lastResult.overall.averageHoldingBars, 1)} bars`
                          : 'N/A'}
                      </div>
                      <div className="text-[10px] text-slate-500 tabular">
                        {lastResult.overall.averageHoldingHours !== null
                          ? `${formatNumber(lastResult.overall.averageHoldingHours, 1)}h`
                          : '—'}
                      </div>
                    </div>
                    <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3">
                      <div className="text-slate-400">Execution Drag</div>
                      <div className="mt-1 text-base font-semibold tabular text-amber-300">
                        $
                        {formatNumber(
                          lastResult.overall.totalFeesUsdt +
                            lastResult.overall.totalFundingUsdt +
                            lastResult.overall.totalSlippageUsdt +
                            lastResult.overall.totalSpreadUsdt,
                          2
                        )}
                      </div>
                      <div className="text-[10px] text-slate-500 tabular">
                        Fee ${formatNumber(lastResult.overall.totalFeesUsdt, 1)} · Fund $
                        {formatNumber(lastResult.overall.totalFundingUsdt, 1)}
                      </div>
                    </div>
                  </div>

                  {/* Equity Curve + IS/OOS Comparison */}
                  <div className="grid grid-cols-1 xl:grid-cols-3 gap-5">
                    <div className="xl:col-span-2 bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-2">
                      <h2 className="text-sm font-semibold text-slate-100">Simulated Equity &amp; Drawdown Curve</h2>
                      {renderEquityAndDrawdownChart(lastResult.equityCurve)}
                      <div className="text-[11px] text-slate-500">{lastResult.disclaimer}</div>
                    </div>

                    <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-3 text-xs">
                      <h2 className="text-sm font-semibold text-slate-100 border-b border-[#1A2844] pb-2">
                        In-Sample vs Out-of-Sample Split
                      </h2>
                      {lastResult.inSample && (
                        <div className="p-2.5 bg-[#080E1A] border border-[#1A2844] rounded space-y-1 tabular">
                          <div className="font-semibold text-slate-200">
                            In-Sample ({Math.round(lastResult.config.inSampleRatio * 100)}%)
                          </div>
                          <div className="flex justify-between text-slate-400">
                            <span>Trades / Win Rate</span>
                            <span className="text-slate-200">
                              {lastResult.inSample.tradeCount} ·{' '}
                              {lastResult.inSample.winRatePct !== null
                                ? `${lastResult.inSample.winRatePct.toFixed(1)}%`
                                : 'N/A'}
                            </span>
                          </div>
                          <div className="flex justify-between text-slate-400">
                            <span>Net Return / Max DD</span>
                            <span className="text-slate-200">
                              {formatPct(lastResult.inSample.totalNetReturnPct)} /{' '}
                              {formatNumber(lastResult.inSample.maxDrawdownPct, 2)}%
                            </span>
                          </div>
                          <div className="flex justify-between text-slate-400">
                            <span>PF / Expectancy</span>
                            <span className="text-slate-200">
                              {lastResult.inSample.profitFactor !== null
                                ? formatNumber(lastResult.inSample.profitFactor, 2)
                                : 'N/A'}{' '}
                              /{' '}
                              {lastResult.inSample.expectancyUsdt !== null
                                ? `$${formatNumber(lastResult.inSample.expectancyUsdt, 2)}`
                                : 'N/A'}
                            </span>
                          </div>
                        </div>
                      )}

                      {lastResult.outOfSample && (
                        <div className="p-2.5 bg-[#080E1A] border border-teal-500/30 rounded space-y-1 tabular">
                          <div className="font-semibold text-teal-300">
                            Out-of-Sample ({Math.round((1 - lastResult.config.inSampleRatio) * 100)}%)
                          </div>
                          <div className="flex justify-between text-slate-400">
                            <span>Trades / Win Rate</span>
                            <span className="text-slate-200">
                              {lastResult.outOfSample.tradeCount} ·{' '}
                              {lastResult.outOfSample.winRatePct !== null
                                ? `${lastResult.outOfSample.winRatePct.toFixed(1)}%`
                                : 'N/A'}
                            </span>
                          </div>
                          <div className="flex justify-between text-slate-400">
                            <span>Net Return / Max DD</span>
                            <span className="text-slate-200">
                              {formatPct(lastResult.outOfSample.totalNetReturnPct)} /{' '}
                              {formatNumber(lastResult.outOfSample.maxDrawdownPct, 2)}%
                            </span>
                          </div>
                          <div className="flex justify-between text-slate-400">
                            <span>PF / Expectancy</span>
                            <span className="text-slate-200">
                              {lastResult.outOfSample.profitFactor !== null
                                ? formatNumber(lastResult.outOfSample.profitFactor, 2)
                                : 'N/A'}{' '}
                              /{' '}
                              {lastResult.outOfSample.expectancyUsdt !== null
                                ? `$${formatNumber(lastResult.outOfSample.expectancyUsdt, 2)}`
                                : 'N/A'}
                            </span>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Walk-Forward Rolling Folds Table */}
                  {lastResult.walkForwardWindows.length > 0 && (
                    <div className="bg-[#0C1425] border border-[#1E2E4A] rounded overflow-hidden">
                      <div className="px-4 py-3 border-b border-[#1A2844] flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <span className="text-sm font-semibold text-slate-100">
                            Walk-Forward Testing ({lastResult.walkForwardWindows.length} Rolling Train → Unseen Test Folds)
                          </span>
                          <p className="text-[11px] text-slate-400">
                            Each fold selects its target R:R strictly on historical training bars and applies it forward to unseen out-of-sample bars.
                          </p>
                        </div>
                        {lastResult.walkForwardSummary && (
                          <div className="text-xs tabular text-teal-300">
                            Combined WF OOS: {lastResult.walkForwardSummary.combinedOosMetrics.tradeCount} trades ·{' '}
                            {formatPct(lastResult.walkForwardSummary.combinedOosMetrics.totalNetReturnPct)} ·{' '}
                            {lastResult.walkForwardSummary.oosProfitableWindows}/
                            {lastResult.walkForwardSummary.windowsCount} profitable folds
                          </div>
                        )}
                      </div>
                      <div className="overflow-x-auto">
                        <table className="w-full text-xs">
                          <thead>
                            <tr className="bg-[#0A1120] border-b border-[#1A2844] text-slate-400 text-left">
                              <th className="py-2 px-3">Fold</th>
                              <th className="py-2 px-3">Test (OOS) Period</th>
                              <th className="py-2 px-3 text-right">Selected RR (IS)</th>
                              <th className="py-2 px-3 text-right">Train IS Return</th>
                              <th className="py-2 px-3 text-right">Unseen OOS Trades</th>
                              <th className="py-2 px-3 text-right">Unseen OOS Return</th>
                              <th className="py-2 px-3 text-right">OOS Profit Factor</th>
                              <th className="py-2 px-3 text-right">OOS Max DD</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-[#15223D] tabular">
                            {lastResult.walkForwardWindows.map((w) => (
                              <tr key={w.window} className="hover:bg-[#111C33]">
                                <td className="py-2 px-3 font-semibold text-slate-200">Fold {w.window}</td>
                                <td className="py-2 px-3 text-slate-400 whitespace-nowrap">
                                  {formatTimestamp(w.testStartTime, settings.timezone)} →{' '}
                                  {formatTimestamp(w.testEndTime, settings.timezone)}
                                </td>
                                <td className="py-2 px-3 text-right text-teal-300 font-semibold">
                                  1:{formatNumber(w.selectedRiskReward, 1)}
                                </td>
                                <td className="py-2 px-3 text-right text-slate-300">
                                  {formatPct(w.inSampleMetrics.totalNetReturnPct)} ({w.inSampleMetrics.tradeCount} tr)
                                </td>
                                <td className="py-2 px-3 text-right text-slate-200">
                                  {w.outOfSampleMetrics.tradeCount}
                                </td>
                                <td
                                  className={`py-2 px-3 text-right font-semibold ${
                                    w.outOfSampleMetrics.totalNetReturnPct >= 0 ? 'text-emerald-400' : 'text-rose-400'
                                  }`}
                                >
                                  {formatPct(w.outOfSampleMetrics.totalNetReturnPct)}
                                </td>
                                <td className="py-2 px-3 text-right text-slate-300">
                                  {w.outOfSampleMetrics.profitFactor !== null
                                    ? formatNumber(w.outOfSampleMetrics.profitFactor, 2)
                                    : 'N/A'}
                                </td>
                                <td className="py-2 px-3 text-right text-rose-400">
                                  {formatNumber(w.outOfSampleMetrics.maxDrawdownPct, 2)}%
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}

                  {/* Simulated Trade Log */}
                  <div className="bg-[#0C1425] border border-[#1E2E4A] rounded overflow-hidden">
                    <div className="px-4 py-3 border-b border-[#1A2844] text-sm font-semibold text-slate-100">
                      Simulated Historical Trades ({lastResult.trades.length})
                    </div>
                    {lastResult.trades.length === 0 ? (
                      <div className="p-6 text-xs text-slate-400">
                        No valid structural setups triggered under strict non-look-ahead rules in this candle window.
                      </div>
                    ) : (
                      <div className="overflow-x-auto">
                        <table className="w-full text-xs">
                          <thead>
                            <tr className="border-b border-[#1A2844] text-slate-400 text-left bg-[#0A1120]">
                              <th className="py-2 px-3">#</th>
                              <th className="py-2 px-3">Segment</th>
                              <th className="py-2 px-3">Side</th>
                              <th className="py-2 px-3">Entry Time</th>
                              <th className="py-2 px-3 text-right">Entry</th>
                              <th className="py-2 px-3 text-right">Exit</th>
                              <th className="py-2 px-3">Exit Reason</th>
                              <th className="py-2 px-3 text-right">Bars</th>
                              <th className="py-2 px-3 text-right">Costs (Fee+Fund+Slip+Sprd)</th>
                              <th className="py-2 px-3 text-right">Net P&amp;L (R)</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-[#15223D] tabular">
                            {lastResult.trades.map((tr) => (
                              <tr key={tr.index}>
                                <td className="py-2 px-3 text-slate-400">{tr.index}</td>
                                <td className="py-2 px-3 text-slate-300 whitespace-nowrap">
                                  {tr.segment}
                                  {tr.walkForwardWindow ? ` #${tr.walkForwardWindow}` : ''}
                                </td>
                                <td className="py-2 px-3">
                                  <StatusBadge label={tr.direction} />
                                </td>
                                <td className="py-2 px-3 text-slate-400 whitespace-nowrap">
                                  {formatTimestamp(tr.entryTime, settings.timezone)}
                                </td>
                                <td className="py-2 px-3 text-right text-slate-200">{formatPrice(tr.entryPrice)}</td>
                                <td className="py-2 px-3 text-right text-slate-200">{formatPrice(tr.exitPrice)}</td>
                                <td className="py-2 px-3 text-slate-300">{tr.exitReason}</td>
                                <td className="py-2 px-3 text-right text-slate-300">{tr.holdingBars}</td>
                                <td className="py-2 px-3 text-right text-slate-400">
                                  ${formatNumber(tr.feesUsdt + tr.fundingUsdt + tr.slippageUsdt + tr.spreadUsdt, 2)}
                                </td>
                                <td
                                  className={`py-2 px-3 text-right font-semibold whitespace-nowrap ${
                                    tr.netPnlUsdt >= 0 ? 'text-emerald-400' : 'text-rose-400'
                                  }`}
                                >
                                  ${formatNumber(tr.netPnlUsdt, 2)}
                                  {tr.rMultiple !== null ? ` (${formatNumber(tr.rMultiple, 2)}R)` : ''}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
};

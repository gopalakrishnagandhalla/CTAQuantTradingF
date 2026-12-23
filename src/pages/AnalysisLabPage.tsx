import React, { useEffect, useState } from 'react';
import { BookPlus, Play, Star, Wallet } from 'lucide-react';
import { CandlestickChart } from '../components/CandlestickChart.tsx';
import { HierarchicalRegimeMatrix } from '../components/HierarchicalRegimeMatrix.tsx';
import { StatusBadge } from '../components/StatusBadge.tsx';
import { useAppState } from '../context/AppContext.tsx';
import {
  SUPPORTED_EXCHANGES,
  type ExchangeId,
  type FullAnalysisReport,
  type PrimaryTimeframe,
  type RegimePolicyMode,
  type UserSettings,
} from '../types/market.ts';
import { api } from '../utils/api.ts';
import {
  formatBps,
  formatNumber,
  formatPct,
  formatPrice,
  formatTimestamp,
  formatUsdCompact,
} from '../utils/format.ts';

interface AnalysisLabPageProps {
  initialExchange: ExchangeId;
  initialSymbol: string;
  settings: UserSettings;
  onAnalysisCompleted: (report: FullAnalysisReport) => void;
  onSaveToJournal: (report: FullAnalysisReport) => void;
  onAddToWatchlist: (exchange: ExchangeId, symbol: string, canonical: string, timeframe: PrimaryTimeframe) => void;
  onCreatePaperTradeFromReport: (report: FullAnalysisReport) => void;
}

const PRIMARY_TIMEFRAMES: PrimaryTimeframe[] = ['5m', '15m', '1h', '4h', '1d'];
const REGIME_POLICIES: RegimePolicyMode[] = ['STRICT', 'BALANCED', 'ADAPTIVE'];

const DEFAULT_SYM: Record<ExchangeId, string> = {
  binance: 'BTCUSDT',
  bybit: 'BTCUSDT',
  bitget: 'BTCUSDT',
  okx: 'BTC-USDT-SWAP',
};

export const AnalysisLabPage: React.FC<AnalysisLabPageProps> = ({
  initialExchange,
  initialSymbol,
  settings,
  onAnalysisCompleted,
  onSaveToJournal,
  onAddToWatchlist,
  onCreatePaperTradeFromReport,
}) => {
  const { liveTicks, wsConnectionState, subscribeMarketFeed } = useAppState();
  const [exchange, setExchange] = useState<ExchangeId>(initialExchange);
  const [symbol, setSymbol] = useState<string>(initialSymbol);
  const [timeframe, setTimeframe] = useState<PrimaryTimeframe>(settings.defaultTimeframe);
  const [regimePolicy, setRegimePolicy] = useState<RegimePolicyMode>('BALANCED');
  const [report, setReport] = useState<FullAnalysisReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);

  useEffect(() => {
    setExchange(initialExchange);
    setSymbol(initialSymbol);
  }, [initialExchange, initialSymbol]);

  const runAnalysis = async (
    ex = exchange,
    sym = symbol,
    tf = timeframe,
    policy = regimePolicy
  ) => {
    const clean = sym.trim().toUpperCase();
    if (!clean) {
      setError('Enter a valid exchange symbol.');
      return;
    }
    setLoading(true);
    setError(null);
    setActionMessage(null);
    try {
      const res = await api.runAnalysis(settings.apiBaseUrl, {
        exchange: ex,
        exchangeSymbol: clean,
        timeframe: tf,
        regimePolicy: policy,
        settings,
      });
      setReport(res);
      onAnalysisCompleted(res);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Analysis pipeline failed');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    runAnalysis(initialExchange, initialSymbol, timeframe, regimePolicy);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialExchange, initialSymbol]);

  // Subscribe active analyzed instrument to live WebSocket ticks for real-time candle & setup check
  useEffect(() => {
    const targetExchange = report?.exchange ?? exchange;
    const rawSym = report?.exchangeSymbol ?? symbol;
    const canonical =
      report?.canonicalAssetId ?? rawSym.toUpperCase().trim().replace(/-?USDT(-SWAP)?$/, '');
    if (canonical) {
      subscribeMarketFeed(canonical, targetExchange);
    }
  }, [report?.exchange, report?.exchangeSymbol, report?.canonicalAssetId, exchange, symbol, subscribeMarketFeed]);

  const closedCandles = report ? report.marketData.candles.filter((c) => c.isClosed) : [];
  const formingCandle = report ? report.marketData.candles.find((c) => !c.isClosed) ?? null : null;
  const activeCanonical = report
    ? report.canonicalAssetId ?? report.exchangeSymbol.toUpperCase().trim().replace(/-?USDT(-SWAP)?$/, '')
    : '';
  const liveTick = report ? liveTicks[`${report.exchange}:${activeCanonical}`] ?? null : null;

  return (
    <div className="space-y-5">
      {/* Control Header */}
      <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h1 className="text-lg font-semibold text-slate-100">Analysis Lab — Deterministic Technical & Verification Engine</h1>
            <p className="text-xs text-slate-400">
              Evaluates closed candles only. Includes Data Quality Gate, Indicators, Market Structure, MTF Stack, Liquidity/Slippage, Funding, Risk Geometry, 6-Factor Confluence, and 13-Check Independent Recheck.
            </p>
          </div>
          {report && (
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  onAddToWatchlist(
                    report.exchange,
                    report.exchangeSymbol,
                    report.canonicalAssetId ?? report.exchangeSymbol,
                    report.timeframe
                  );
                  setActionMessage(`Added ${report.exchangeSymbol} (${report.exchange.toUpperCase()}) to Watchlist.`);
                }}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs bg-[#132038] hover:bg-[#1B2C4D] border border-[#243656] text-slate-200 rounded cursor-pointer"
              >
                <Star className="w-3.5 h-3.5 text-amber-400" /> Watchlist
              </button>
              <button
                type="button"
                onClick={() => {
                  onSaveToJournal(report);
                  setActionMessage(`Saved snapshot ${report.verification.verificationId} to Research Journal.`);
                }}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs bg-[#132038] hover:bg-[#1B2C4D] border border-[#243656] text-slate-200 rounded cursor-pointer"
              >
                <BookPlus className="w-3.5 h-3.5 text-teal-400" /> Save to Journal
              </button>
              {report.setup.validGeometry && report.setup.direction !== 'NONE' && (
                <button
                  type="button"
                  onClick={() => {
                    onCreatePaperTradeFromReport(report);
                    setActionMessage(`Opened simulated paper trade for ${report.exchangeSymbol} (${report.setup.direction}).`);
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs bg-[#132038] hover:bg-[#1B2C4D] border border-teal-500/40 text-teal-300 rounded cursor-pointer"
                >
                  <Wallet className="w-3.5 h-3.5" /> Paper Trade Setup
                </button>
              )}
            </div>
          )}
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            runAnalysis();
          }}
          className="flex flex-wrap items-end gap-3 text-xs"
        >
          <div>
            <label className="block text-slate-400 mb-1">Exchange</label>
            <select
              value={exchange}
              onChange={(e) => {
                const next = e.target.value as ExchangeId;
                setExchange(next);
                if (symbol === DEFAULT_SYM[exchange]) setSymbol(DEFAULT_SYM[next]);
              }}
              className="px-3 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
            >
              {SUPPORTED_EXCHANGES.map((ex) => (
                <option key={ex} value={ex}>
                  {ex.toUpperCase()}
                </option>
              ))}
            </select>
          </div>
          <div className="min-w-[180px]">
            <label className="block text-slate-400 mb-1">Symbol</label>
            <input
              type="text"
              value={symbol}
              onChange={(e) => setSymbol(e.target.value.toUpperCase())}
              className="w-full px-3 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular focus:outline-none focus:border-teal-500"
            />
          </div>
          <div>
            <label className="block text-slate-400 mb-1">Primary Timeframe (MTF Stack)</label>
            <div className="inline-flex bg-[#080E1A] border border-[#1E2E4A] rounded p-0.5">
              {PRIMARY_TIMEFRAMES.map((tf) => (
                <button
                  key={tf}
                  type="button"
                  onClick={() => {
                    setTimeframe(tf);
                    runAnalysis(exchange, symbol, tf, regimePolicy);
                  }}
                  className={`px-2.5 py-1 rounded text-xs tabular cursor-pointer ${
                    timeframe === tf ? 'bg-teal-600 text-slate-950 font-semibold' : 'text-slate-400 hover:text-slate-100'
                  }`}
                >
                  {tf}
                </button>
              ))}
            </div>
          </div>
          <div>
            <label className="block text-slate-400 mb-1">15M / 1H / 4H Regime Policy</label>
            <div className="inline-flex bg-[#080E1A] border border-[#1E2E4A] rounded p-0.5">
              {REGIME_POLICIES.map((pol) => (
                <button
                  key={pol}
                  type="button"
                  onClick={() => {
                    setRegimePolicy(pol);
                    runAnalysis(exchange, symbol, timeframe, pol);
                  }}
                  className={`px-2.5 py-1 rounded text-xs font-mono cursor-pointer ${
                    regimePolicy === pol ? 'bg-teal-600 text-slate-950 font-semibold' : 'text-slate-400 hover:text-slate-100'
                  }`}
                >
                  {pol}
                </button>
              ))}
            </div>
          </div>
          <button
            type="submit"
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-4 py-1.5 bg-teal-600 hover:bg-teal-500 disabled:opacity-50 text-slate-950 font-semibold rounded cursor-pointer"
          >
            <Play className="w-3.5 h-3.5" />
            {loading ? 'Analyzing...' : 'Run Deterministic Analysis'}
          </button>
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

      {loading && !report && (
        <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-8 text-center text-sm text-slate-400">
          Fetching primary, lower, and higher timeframe candles, order book, and funding data...
        </div>
      )}

      {report && (
        <div className="space-y-5">
          {/* Executive Audit Strip */}
          <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-7 gap-3 text-xs">
            <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3">
              <div className="text-slate-400">Data Quality Gate</div>
              <div className="mt-1.5"><StatusBadge label={report.dataQuality.status} /></div>
              <div className="text-[11px] text-slate-500 tabular mt-1">
                {report.dataQuality.closedCandlesCount} closed ({report.dataQuality.formingCandlesExcluded} forming excl.)
              </div>
            </div>
            <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3">
              <div className="text-slate-400">Trend (1H / 15M)</div>
              <div className="mt-1.5">
                <StatusBadge
                  label={
                    report.trendArchitecture?.finalTrendDecision ??
                    report.hierarchicalRegime?.decision ??
                    'UNAVAILABLE'
                  }
                  tone={
                    report.trendArchitecture?.finalTrendDecision === 'LONG_CANDIDATE' ||
                    report.trendArchitecture?.finalTrendDecision === 'SHORT_CANDIDATE' ||
                    report.hierarchicalRegime?.decision === 'ALLOW_LONG' ||
                    report.hierarchicalRegime?.decision === 'ALLOW_SHORT'
                      ? 'pass'
                      : report.trendArchitecture?.finalTrendDecision === 'NO_TRADE'
                        ? 'neutral'
                        : 'fail'
                  }
                />
              </div>
              <div className="text-[11px] text-slate-500 font-mono mt-1 truncate">
                {report.trendArchitecture
                  ? `4H ctx: ${report.trendArchitecture.optionalContextStatus} (opt.)`
                  : report.hierarchicalRegime
                    ? `${report.hierarchicalRegime.policyMode} · ${report.hierarchicalRegime.htfAlignment}`
                    : 'Not evaluated'}
              </div>
            </div>
            <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3">
              <div className="text-slate-400">MTF Confirmation</div>
              <div className="mt-1.5"><StatusBadge label={report.mtf.status} /></div>
              <div className="text-[11px] text-slate-500 tabular mt-1">
                {report.mtf.lower.timeframe}/{report.mtf.primary.timeframe}/{report.mtf.higher.timeframe}
              </div>
            </div>
            <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3">
              <div className="text-slate-400">Liquidity & Slippage</div>
              <div className="mt-1.5"><StatusBadge label={report.liquidity.status} /></div>
              <div className="text-[11px] text-slate-500 tabular mt-1">
                Spread {formatBps(report.liquidity.spreadBps)} · Slip {formatBps(report.liquidity.estimatedSlippageBps)}
              </div>
            </div>
            <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3">
              <div className="text-slate-400">Funding Filter</div>
              <div className="mt-1.5"><StatusBadge label={report.funding.status} /></div>
              <div className="text-[11px] text-slate-500 tabular mt-1">
                Adverse: {formatBps(report.funding.adverseFundingCostBps)}
              </div>
            </div>
            <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3">
              <div className="text-slate-400">Confluence Factors</div>
              <div className="mt-1.5"><StatusBadge label={report.confluence.status} /></div>
              <div className="text-[11px] text-slate-500 tabular mt-1">
                {report.confluence.alignedFactors}/{report.confluence.availableFactors} aligned · {report.confluence.conflictingFactors} conflicts
              </div>
            </div>
            <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3">
              <div className="text-slate-400">Independent Verifier</div>
              <div className="mt-1.5"><StatusBadge label={report.verification.overallStatus} /></div>
              <div className="text-[10px] text-slate-500 tabular mt-1 truncate">
                signal_approved=false · exec=false
              </div>
            </div>
          </div>

          {/* Fail-closed blocking banner if Data Quality blocked */}
          {!report.dataQuality.passed && (
            <div className="bg-rose-950/35 border border-rose-500/40 rounded p-4 text-xs text-rose-200 space-y-1.5">
              <div className="font-semibold text-sm">Analysis Blocked by Mandatory Data Quality Engine</div>
              <p className="text-rose-200/80">
                Technical indicators and candidate generation were halted to prevent decisions on missing, stale, or invalid data.
              </p>
              <ul className="list-disc pl-5 space-y-0.5">
                {report.dataQuality.blockingReasons.map((r, i) => (
                  <li key={i}>{r}</li>
                ))}
              </ul>
            </div>
          )}

          {/* Hierarchical 15M / 1H / 4H Market Regime Matrix */}
          {report.hierarchicalRegime && (
            <HierarchicalRegimeMatrix
              hierarchical={report.hierarchicalRegime}
              timezone={settings.timezone}
            />
          )}

          {/* Early Setup Detection, SMC & Anti-Chasing Intelligence */}
          {report.earlySetup && (
            <section className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1A2844] pb-2">
                <div>
                  <h2 className="text-sm font-semibold text-slate-100">
                    Early Setup Detection &amp; SMC Intelligence
                  </h2>
                  <div className="text-[11px] text-slate-400 mt-0.5">
                    Separated from confirmed research signals · Closed candles only · signal_approved=false
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <StatusBadge
                    label={report.earlySetup.state}
                    tone={
                      report.earlySetup.state === 'ENTRY_READY'
                        ? 'pass'
                        : report.earlySetup.state === 'INVALIDATED' || report.earlySetup.state === 'EXPIRED'
                          ? 'fail'
                          : 'warn'
                    }
                  />
                  <StatusBadge
                    label={`Quality ${report.earlySetup.setupQuality.score}/100 (${report.earlySetup.setupQuality.grade})`}
                    tone={
                      report.earlySetup.setupQuality.grade === 'A'
                        ? 'pass'
                        : report.earlySetup.setupQuality.grade === 'BLOCKED'
                          ? 'fail'
                          : 'warn'
                    }
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3">
                <div className="bg-[#0A1120] border border-[#1A2844] rounded p-2.5 space-y-1">
                  <div className="text-slate-400">Anti-Chasing / Late Entry Guard</div>
                  <div className={report.earlySetup.lateEntry.isLateEntry ? 'text-rose-300 font-semibold' : report.earlySetup.lateEntry.structurallyExtended ? 'text-amber-300 font-semibold' : 'text-emerald-300 font-semibold'}>
                    {report.earlySetup.lateEntry.isLateEntry ? 'LATE ENTRY BLOCKED' : report.earlySetup.lateEntry.structurallyExtended ? 'LATE WARNING' : 'IN ENTRY WINDOW'}
                  </div>
                  <div className="text-[11px] text-slate-400 tabular">
                    {report.earlySetup.lateEntry.distanceFromZonePct !== null
                      ? `Zone dist: ${report.earlySetup.lateEntry.distanceFromZonePct.toFixed(2)}% (${report.earlySetup.lateEntry.distanceFromZoneAtr ?? '—'} ATR)`
                      : 'No zone extension'}
                    {report.earlySetup.lateEntry.swingExtensionAtr != null
                      ? ` · ${report.earlySetup.lateEntry.swingExtensionAtr} ATR from swing`
                      : ''}
                    {report.earlySetup.lateEntry.projectedRiskReward !== null
                      ? ` · Live R:R 1:${report.earlySetup.lateEntry.projectedRiskReward.toFixed(2)}`
                      : ''}
                  </div>
                </div>

                <div className="bg-[#0A1120] border border-[#1A2844] rounded p-2.5 space-y-1">
                  <div className="text-slate-400">Premium / Discount Zone</div>
                  <div className="text-slate-100 font-semibold tabular">
                    {report.earlySetup.premiumDiscount
                      ? `${report.earlySetup.premiumDiscount.zone} (${report.earlySetup.premiumDiscount.positionPct}%)`
                      : 'Unavailable'}
                  </div>
                  <div className="text-[11px] text-slate-400 tabular">
                    {report.earlySetup.premiumDiscount
                      ? `Eq: ${formatPrice(report.earlySetup.premiumDiscount.equilibriumPrice)} · OTE [${formatPrice(report.earlySetup.premiumDiscount.oteLow)}–${formatPrice(report.earlySetup.premiumDiscount.oteHigh)}]`
                      : 'Swing range not established'}
                  </div>
                </div>

                <div className="bg-[#0A1120] border border-[#1A2844] rounded p-2.5 space-y-1">
                  <div className="text-slate-400">Order Block &amp; Displacement</div>
                  <div className="text-slate-100 font-semibold">
                    {report.earlySetup.displacementObserved ? 'Displacement Confirmed' : 'No Recent Displacement'}
                  </div>
                  <div className="text-[11px] text-slate-400 tabular">
                    {report.earlySetup.orderBlockCandidate
                      ? `${report.earlySetup.orderBlockCandidate.direction} OB [${formatPrice(report.earlySetup.orderBlockCandidate.zoneLow)}–${formatPrice(report.earlySetup.orderBlockCandidate.zoneHigh)}] (${report.earlySetup.orderBlockCandidate.status})`
                      : 'No active Order Block candidate'}
                  </div>
                </div>

                <div className="bg-[#0A1120] border border-[#1A2844] rounded p-2.5 space-y-1">
                  <div className="text-slate-400">MTF Liquidity Alignment (1H / 15M · 4H Opt.)</div>
                  <div className="flex items-center gap-2">
                    <StatusBadge label={report.mtfLiquidity?.alignment ?? 'UNAVAILABLE'} tone={report.mtfLiquidity?.alignedForDirection ? 'pass' : 'warn'} />
                  </div>
                  <div className="text-[11px] text-slate-400">
                    {report.mtfLiquidity?.reasons[0] ?? 'Cross-timeframe liquidity pools aligned'}
                  </div>
                </div>
              </div>

              <div className="p-2.5 bg-[#080E1A] border border-[#15223D] rounded text-[11px] text-slate-300 leading-relaxed">
                <span className="font-semibold text-teal-300">Setup Quality Explanation: </span>
                {report.earlySetup.explanation}
              </div>

              {(report.earlySetup.blockingReasons.length > 0 || report.earlySetup.missingConfirmations.length > 0) && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-[11px]">
                  {report.earlySetup.triggerReasons.length > 0 && (
                    <div className="p-2.5 bg-emerald-950/20 border border-emerald-500/25 rounded text-emerald-200 space-y-0.5">
                      <div className="font-semibold text-emerald-300">Observed SMC Triggers</div>
                      {report.earlySetup.triggerReasons.map((r, i) => <div key={i}>• {r}</div>)}
                    </div>
                  )}
                  <div className="p-2.5 bg-amber-950/20 border border-amber-500/25 rounded text-amber-200 space-y-0.5">
                    <div className="font-semibold text-amber-300">Missing Confirmations / Blockers</div>
                    {[...report.earlySetup.blockingReasons, ...report.earlySetup.missingConfirmations].slice(0, 5).map((r, i) => (
                      <div key={i}>• {r}</div>
                    ))}
                  </div>
                </div>
              )}
            </section>
          )}

          {/* Chart with Live Candle & Setup Proximity Check */}
          {closedCandles.length > 0 && report && (
            <CandlestickChart
              candles={closedCandles}
              formingCandle={formingCandle}
              liveTick={liveTick}
              timeframe={report.timeframe}
              wsConnectionState={wsConnectionState}
              titleLabel={`${report.exchangeSymbol} · ${report.exchange.toUpperCase()} · ${report.timeframe}`}
              onCandleClosed={() => {
                if (!loading) void runAnalysis(report.exchange, report.exchangeSymbol, report.timeframe, regimePolicy);
              }}
              series={report.technical?.series ?? []}
              swings={report.structure?.swingPoints ?? []}
              fvgs={report.structure?.fairValueGaps ?? []}
              setup={report.setup}
              timezone={settings.timezone}
              height={420}
            />
          )}

          {/* Data Quality + MTF Stack */}
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-5">
            <section className="bg-[#0C1425] border border-[#1E2E4A] rounded">
              <div className="px-4 py-3 border-b border-[#1A2844] flex items-center justify-between text-xs">
                <h2 className="text-sm font-semibold text-slate-100">Data Quality Engine Checks</h2>
                <span className="text-slate-500 tabular">{formatTimestamp(report.dataQuality.evaluatedAt, settings.timezone)}</span>
              </div>
              <div className="divide-y divide-[#15223D] text-xs">
                {report.dataQuality.checks.map((chk) => (
                  <div key={chk.code} className="px-4 py-2.5 flex items-start justify-between gap-3">
                    <div>
                      <div className="font-medium text-slate-200">{chk.label}</div>
                      <div className="text-[11px] text-slate-400 mt-0.5">{chk.detail}</div>
                    </div>
                    <StatusBadge label={chk.status} />
                  </div>
                ))}
              </div>
            </section>

            <section className="bg-[#0C1425] border border-[#1E2E4A] rounded">
              <div className="px-4 py-3 border-b border-[#1A2844] flex items-center justify-between text-xs">
                <h2 className="text-sm font-semibold text-slate-100">Multi-Timeframe Confirmation Stack</h2>
                <div className="flex items-center gap-2">
                  <StatusBadge label={report.mtf.status} />
                  <StatusBadge label={report.mtf.checkStatus} />
                </div>
              </div>
              <div className="p-4 space-y-3 text-xs">
                <table className="w-full">
                  <thead>
                    <tr className="border-b border-[#1A2844] text-slate-400 text-left">
                      <th className="py-2 font-medium">Role</th>
                      <th className="py-2 font-medium">Timeframe</th>
                      <th className="py-2 font-medium text-right">Closed Candles</th>
                      <th className="py-2 font-medium">Quality</th>
                      <th className="py-2 font-medium">Directional Bias</th>
                      <th className="py-2 font-medium text-right">Check</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#15223D]">
                    {[report.mtf.lower, report.mtf.primary, report.mtf.higher].map((tier) => (
                      <tr key={tier.role}>
                        <td className="py-2 text-slate-300 font-medium">{tier.role}</td>
                        <td className="py-2 tabular text-slate-200">{tier.timeframe}</td>
                        <td className="py-2 tabular text-right text-slate-300">{tier.closedCandleCount}</td>
                        <td className="py-2"><StatusBadge label={tier.dataQualityStatus} /></td>
                        <td className="py-2"><StatusBadge label={tier.bias} /></td>
                        <td className="py-2 text-right"><StatusBadge label={tier.alignmentStatus} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {report.mtf.blockingReasons.length > 0 && (
                  <div className="p-2.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-[11px] text-amber-300 space-y-0.5">
                    {report.mtf.blockingReasons.map((r, i) => (
                      <div key={i}>{r}</div>
                    ))}
                  </div>
                )}
                <div className="text-[11px] text-slate-500">
                  All three timeframes must have ≥ 60 valid closed candles and agree with the candidate direction. Alignment is deterministic and never converted into a probability.
                </div>
              </div>
            </section>
          </div>

          {/* Technical Indicators + Market Structure, Liquidity Observations & FVG Lifecycle */}
          {report.technical && report.structure && (
            <div className="grid grid-cols-1 xl:grid-cols-2 gap-5">
              <section className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-4 text-xs">
                <div className="flex items-center justify-between border-b border-[#1A2844] pb-2">
                  <div>
                    <h2 className="text-sm font-semibold text-slate-100">Technical Indicators (Closed Candles Only)</h2>
                    <div className="text-[11px] text-slate-500 mt-0.5 tabular">
                      Computed on {report.technical.closedCandleCount} verified closed candles · Latest Close: {formatPrice(report.technical.latestClose)}
                    </div>
                  </div>
                  <StatusBadge label={report.technical.trend.directionalBias} />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="space-y-1.5 bg-[#0A1120] border border-[#1A2844] rounded p-3">
                    <div className="text-slate-300 font-semibold">Trend (EMA 20 / 50 / 200 & Slopes)</div>
                    <div className="flex justify-between"><span className="text-slate-500">EMA 20</span><span className="tabular text-slate-100">{formatPrice(report.technical.trend.ema20)}</span></div>
                    <div className="flex justify-between"><span className="text-slate-500">EMA 50</span><span className="tabular text-slate-100">{formatPrice(report.technical.trend.ema50)}</span></div>
                    <div className="flex justify-between"><span className="text-slate-500">EMA 200</span><span className="tabular text-slate-100">{formatPrice(report.technical.trend.ema200)}</span></div>
                    <div className="flex justify-between"><span className="text-slate-500">EMA 20 Slope (3-bar)</span><span className="tabular text-slate-200">{formatPct(report.technical.trend.ema20SlopePct, 3)}</span></div>
                    <div className="flex justify-between"><span className="text-slate-500">EMA 50 Slope (3-bar)</span><span className="tabular text-slate-200">{formatPct(report.technical.trend.ema50SlopePct, 3)}</span></div>
                    <p className="pt-1.5 border-t border-[#15223D] text-[11px] text-slate-400 leading-relaxed">
                      {report.technical.trend.rationale}
                    </p>
                  </div>

                  <div className="space-y-1.5 bg-[#0A1120] border border-[#1A2844] rounded p-3">
                    <div className="text-slate-300 font-semibold">Momentum (RSI 14, MACD, ADX / DI)</div>
                    <div className="flex justify-between"><span className="text-slate-500">RSI (14)</span><span className="tabular text-slate-100">{formatNumber(report.technical.momentum.rsi14, 2)}</span></div>
                    <div className="flex items-center justify-between gap-2 text-[11px] font-mono">
                      <span className="text-slate-500">LONG: RSI &lt; 45</span>
                      <span className={report.technical.momentum.rsi14 === null || !Number.isFinite(report.technical.momentum.rsi14) ? 'text-amber-300' : report.technical.momentum.rsi14 < 45 ? 'text-emerald-300' : 'text-rose-300'}>
                        {report.technical.momentum.rsi14 === null || !Number.isFinite(report.technical.momentum.rsi14) ? 'BLOCKED' : report.technical.momentum.rsi14 < 45 ? 'PASS' : 'FAIL'}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 text-[11px] font-mono">
                      <span className="text-slate-500">SHORT: RSI &gt; 55</span>
                      <span className={report.technical.momentum.rsi14 === null || !Number.isFinite(report.technical.momentum.rsi14) ? 'text-amber-300' : report.technical.momentum.rsi14 > 55 ? 'text-emerald-300' : 'text-rose-300'}>
                        {report.technical.momentum.rsi14 === null || !Number.isFinite(report.technical.momentum.rsi14) ? 'BLOCKED' : report.technical.momentum.rsi14 > 55 ? 'PASS' : 'FAIL'}
                      </span>
                    </div>
                    <div className="flex justify-between"><span className="text-slate-500">MACD / Signal</span><span className="tabular text-slate-200">{formatNumber(report.technical.momentum.macd, 4)} / {formatNumber(report.technical.momentum.macdSignal, 4)}</span></div>
                    <div className="flex justify-between"><span className="text-slate-500">MACD Histogram</span><span className="tabular text-slate-100">{formatNumber(report.technical.momentum.macdHistogram, 4)}</span></div>
                    <div className="flex justify-between"><span className="text-slate-500">ADX (14)</span><span className="tabular text-slate-100">{formatNumber(report.technical.momentum.adx14, 2)}</span></div>
                    <div className="flex justify-between"><span className="text-slate-500">+DI / -DI (14)</span><span className="tabular text-slate-200">{formatNumber(report.technical.momentum.plusDi14, 1)} / {formatNumber(report.technical.momentum.minusDi14, 1)}</span></div>
                    <p className="pt-1.5 border-t border-[#15223D] text-[11px] text-slate-400 leading-relaxed">
                      {report.technical.momentum.adx14 !== null
                        ? report.technical.momentum.adx14 >= 25
                          ? `ADX ≥ 25 indicates an active directional trend (${(report.technical.momentum.plusDi14 ?? 0) >= (report.technical.momentum.minusDi14 ?? 0) ? '+DI dominant' : '-DI dominant'}).`
                          : report.technical.momentum.adx14 >= 18
                            ? 'ADX between 18 and 25 indicates developing directional strength.'
                            : 'ADX < 18 indicates low trend strength / range-bound conditions.'
                        : 'Insufficient bars for ADX regime classification.'}
                    </p>
                  </div>

                  <div className="space-y-1.5 bg-[#0A1120] border border-[#1A2844] rounded p-3">
                    <div className="text-slate-300 font-semibold">Volatility (ATR 14 & Bollinger Bands 20,2)</div>
                    <div className="flex justify-between"><span className="text-slate-500">ATR (14) / % Price</span><span className="tabular text-slate-100">{formatPrice(report.technical.volatility.atr14)} ({formatNumber(report.technical.volatility.atrRelativePct, 3)}%)</span></div>
                    <div className="flex justify-between"><span className="text-slate-500">BB Upper / Mid</span><span className="tabular text-slate-200">{formatPrice(report.technical.volatility.bbUpper)} / {formatPrice(report.technical.volatility.bbMiddle)}</span></div>
                    <div className="flex justify-between"><span className="text-slate-500">BB Lower</span><span className="tabular text-slate-200">{formatPrice(report.technical.volatility.bbLower)}</span></div>
                    <div className="flex justify-between"><span className="text-slate-500">BB Width %</span><span className="tabular text-slate-100">{formatNumber(report.technical.volatility.bbWidthPct, 2)}%</span></div>
                    <div className="flex justify-between"><span className="text-slate-500">Last Closed Range</span><span className="tabular text-slate-200">{formatNumber(report.technical.volatility.lastCandleRangePct, 2)}%</span></div>
                  </div>

                  <div className="space-y-1.5 bg-[#0A1120] border border-[#1A2844] rounded p-3">
                    <div className="text-slate-300 font-semibold">Relative Volume (vs 20-Bar SMA)</div>
                    <div className="flex justify-between"><span className="text-slate-500">Relative Volume</span><span className="tabular text-slate-100">{formatNumber(report.technical.volume.relativeVolume, 2)}x</span></div>
                    <div className="flex justify-between"><span className="text-slate-500">Regime</span><StatusBadge label={report.technical.volume.state} tone={report.technical.volume.state === 'EXPANSION' ? 'pass' : 'neutral'} /></div>
                    <div className="flex justify-between"><span className="text-slate-500">Last Closed Vol</span><span className="tabular text-slate-200">{formatNumber(report.technical.volume.lastVolume, 2)}</span></div>
                    <div className="flex justify-between"><span className="text-slate-500">20-Bar SMA Vol</span><span className="tabular text-slate-200">{formatNumber(report.technical.volume.sma20Volume, 2)}</span></div>
                    <p className="pt-1.5 border-t border-[#15223D] text-[11px] text-slate-400 leading-relaxed">
                      Expansion ≥ 1.25x SMA; Contraction ≤ 0.75x SMA. Computed strictly on completed candles.
                    </p>
                  </div>
                </div>
              </section>

              <section className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-3.5 text-xs">
                <div className="flex items-center justify-between border-b border-[#1A2844] pb-2">
                  <div>
                    <h2 className="text-sm font-semibold text-slate-100">Market Structure, Liquidity & Fair Value Gaps</h2>
                    <div className="text-[11px] text-slate-500 mt-0.5">
                      Deterministic swing pivots (HH/HL/LH/LL), BOS/CHOCH, equal highs/lows, sweeps, S/R, and FVG lifecycle
                    </div>
                  </div>
                  <StatusBadge label={report.structure.structureBias} />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div className="bg-[#0A1120] border border-[#1A2844] rounded p-2.5">
                    <div className="text-slate-400">Recent Swing High</div>
                    <div className="tabular font-semibold text-slate-100 mt-0.5">
                      {report.structure.recentSwingHigh
                        ? `${formatPrice(report.structure.recentSwingHigh.price)} (${report.structure.recentSwingHigh.label})`
                        : 'Not Available'}
                    </div>
                  </div>
                  <div className="bg-[#0A1120] border border-[#1A2844] rounded p-2.5">
                    <div className="text-slate-400">Recent Swing Low</div>
                    <div className="tabular font-semibold text-slate-100 mt-0.5">
                      {report.structure.recentSwingLow
                        ? `${formatPrice(report.structure.recentSwingLow.price)} (${report.structure.recentSwingLow.label})`
                        : 'Not Available'}
                    </div>
                  </div>
                </div>

                <div>
                  <div className="text-slate-300 font-medium mb-1">Recent BOS / CHOCH Events</div>
                  {report.structure.events.length === 0 ? (
                    <div className="text-slate-500">No structure breaks detected in closed-candle window.</div>
                  ) : (
                    <div className="space-y-1 max-h-28 overflow-y-auto">
                      {report.structure.events.slice(-4).reverse().map((ev, i) => (
                        <div key={i} className="flex items-center justify-between gap-2 py-1 border-b border-[#15223D]">
                          <div className="min-w-0">
                            <div className="text-slate-200">{ev.description}</div>
                            <div className="text-[10px] text-slate-500 tabular">
                              Break Close: {formatPrice(ev.breakClose)} · {formatTimestamp(ev.openTime, settings.timezone)}
                            </div>
                          </div>
                          <StatusBadge label={`${ev.direction} ${ev.type}`} tone={ev.direction === 'BULLISH' ? 'pass' : 'fail'} />
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div>
                  <div className="text-slate-300 font-medium mb-1">
                    Liquidity Observations, Equal Highs/Lows, Sweeps & S/R ({report.structure.liquidityObservations.length})
                  </div>
                  {report.structure.liquidityObservations.length === 0 ? (
                    <div className="text-slate-500">No rule-based equal highs/lows, sweeps, or S/R zones identified.</div>
                  ) : (
                    <div className="space-y-1 max-h-32 overflow-y-auto">
                      {report.structure.liquidityObservations.slice(-6).reverse().map((obs, i) => (
                        <div key={i} className="flex items-start justify-between gap-2 py-1 border-b border-[#15223D]">
                          <div className="min-w-0">
                            <div className="text-slate-200">{obs.description}</div>
                            <div className="text-[10px] text-slate-500 tabular">
                              Zone: {formatPrice(obs.priceLow)} – {formatPrice(obs.priceHigh)} · {formatTimestamp(obs.referenceTime, settings.timezone)}
                            </div>
                          </div>
                          <StatusBadge
                            label={obs.type.replace(/_/g, ' ')}
                            tone={
                              obs.type === 'SUPPORT_ZONE' || obs.type === 'POSSIBLE_SWEEP_LOW'
                                ? 'pass'
                                : obs.type === 'RESISTANCE_ZONE' || obs.type === 'POSSIBLE_SWEEP_HIGH'
                                  ? 'fail'
                                  : 'warn'
                            }
                          />
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div>
                  <div className="text-slate-300 font-medium mb-1">
                    Fair Value Gap Lifecycle ({report.structure.unmitigatedFvgCount} active/partial of {report.structure.fairValueGaps.length} recent)
                  </div>
                  {report.structure.fairValueGaps.length === 0 ? (
                    <div className="text-slate-500">No 3-candle Fair Value Gaps detected in recent window.</div>
                  ) : (
                    <div className="space-y-1 max-h-28 overflow-y-auto">
                      {report.structure.fairValueGaps.slice(-5).reverse().map((fvg) => (
                        <div key={fvg.id} className="flex items-center justify-between gap-2 py-1 border-b border-[#15223D] tabular">
                          <span className={fvg.direction === 'BULLISH' ? 'text-emerald-400' : 'text-rose-400'}>
                            {fvg.direction} FVG: {formatPrice(fvg.low)} – {formatPrice(fvg.high)}
                            {typeof fvg.fillPct === 'number' ? ` (${fvg.fillPct}% filled)` : ''}
                          </span>
                          <StatusBadge
                            label={fvg.status.replace(/_/g, ' ')}
                            tone={
                              fvg.status === 'UNMITIGATED' || fvg.status === 'PARTIALLY_FILLED'
                                ? 'warn'
                                : fvg.status === 'INVALIDATED'
                                  ? 'fail'
                                  : 'neutral'
                            }
                          />
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="text-[11px] text-slate-500">{report.structure.note}</div>
              </section>
            </div>
          )}

          {/* Liquidity + Funding + Risk Setup */}
          <div className="grid grid-cols-1 xl:grid-cols-3 gap-5 text-xs">
            <section className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-2.5">
              <div className="flex items-center justify-between border-b border-[#1A2844] pb-2">
                <h2 className="text-sm font-semibold text-slate-100">Liquidity & Slippage</h2>
                <StatusBadge label={report.liquidity.status} />
              </div>
              <div className="flex justify-between"><span className="text-slate-400">Evaluated Side / Mid Price</span><span className="tabular text-slate-200">{report.liquidity.evaluatedSide} · {formatPrice(report.liquidity.midPrice)}</span></div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-400">Qty Normalization</span>
                <div className="flex items-center gap-2">
                  <span className="tabular text-slate-300">{report.liquidity.quantityNormalized ? 'Verified' : 'Blocked'}</span>
                  <StatusBadge label={report.liquidity.checks.quantityNormalization} />
                </div>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-400">Spread (max {report.liquidity.config.maxSpreadBps} bps)</span>
                <div className="flex items-center gap-2">
                  <span className="tabular text-slate-200">{formatBps(report.liquidity.spreadBps)}</span>
                  <StatusBadge label={report.liquidity.checks.spread} />
                </div>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-400">Visible Depth (min {formatUsdCompact(report.liquidity.config.minVisibleDepthUsdt)})</span>
                <div className="flex items-center gap-2">
                  <span className="tabular text-slate-200">{formatUsdCompact(report.liquidity.visibleDepthUsdt)}</span>
                  <StatusBadge label={report.liquidity.checks.visibleDepth} />
                </div>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-400">Book Freshness (max {report.liquidity.config.maxOrderBookAgeSec}s)</span>
                <div className="flex items-center gap-2">
                  <span className="tabular text-slate-200">{report.liquidity.orderBookAgeSec !== null ? `${report.liquidity.orderBookAgeSec.toFixed(2)}s` : 'N/A'}</span>
                  <StatusBadge label={report.liquidity.checks.freshness} />
                </div>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-slate-400">Est. Slippage (max {report.liquidity.config.maxSlippageBps} bps)</span>
                <div className="flex items-center gap-2">
                  <span className="tabular text-slate-200">{formatBps(report.liquidity.estimatedSlippageBps)}</span>
                  <StatusBadge label={report.liquidity.checks.slippage} />
                </div>
              </div>
              <div className="flex justify-between"><span className="text-slate-400">Est. VWAP / Fill ({formatUsdCompact(report.liquidity.config.testNotionalUsdt)})</span><span className="tabular text-slate-200">{formatPrice(report.liquidity.estimatedAvgFillPrice)} ({report.liquidity.levelsConsumed} lvls)</span></div>
              {report.liquidity.blockingReasons.length > 0 && (
                <div className="p-2 bg-rose-950/30 border border-rose-500/30 rounded text-[11px] text-rose-300 space-y-0.5">
                  {report.liquidity.blockingReasons.map((r, i) => <div key={i}>{r}</div>)}
                </div>
              )}
              <div className="text-[11px] text-slate-500">{report.liquidity.disclaimer}</div>
            </section>

            <section className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-2.5">
              <div className="flex items-center justify-between border-b border-[#1A2844] pb-2">
                <h2 className="text-sm font-semibold text-slate-100">Funding Confirmation</h2>
                <StatusBadge label={report.funding.status} />
              </div>
              <div className="flex justify-between"><span className="text-slate-400">Current Funding Rate</span><span className="tabular text-slate-200">{formatBps(report.funding.fundingRateBps)}</span></div>
              <div className="flex justify-between"><span className="text-slate-400">Candidate Direction</span><span className="tabular text-slate-200">{report.funding.candidateDirection}</span></div>
              <div className="flex justify-between"><span className="text-slate-400">Adverse Funding Cost</span><span className="tabular text-slate-200">{formatBps(report.funding.adverseFundingCostBps)}</span></div>
              <div className="flex justify-between"><span className="text-slate-400">Max Adverse Threshold</span><span className="tabular text-slate-200">{report.funding.maxAdverseFundingBps} bps / interval</span></div>
              <div className="flex justify-between"><span className="text-slate-400">Next Settlement</span><span className="tabular text-slate-200">{formatTimestamp(report.funding.nextSettlementTime, settings.timezone)}</span></div>
              {report.funding.blockingReasons.length > 0 && (
                <div className="p-2 bg-amber-950/30 border border-amber-500/30 rounded text-[11px] text-amber-300 space-y-0.5">
                  {report.funding.blockingReasons.map((r, i) => <div key={i}>{r}</div>)}
                </div>
              )}
              <div className="text-[11px] text-slate-500">
                Uses latest reported funding rate only. Positive funding is adverse for LONG; negative funding is adverse for SHORT. Future funding is not predicted.
              </div>
            </section>

            <section className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-2.5">
              <div className="flex items-center justify-between border-b border-[#1A2844] pb-2">
                <h2 className="text-sm font-semibold text-slate-100">Conditional Research Setup & Risk</h2>
                <div className="flex items-center gap-1.5">
                  {report.setup.validGeometry && <StatusBadge label={report.setup.direction} tone="pass" />}
                  <StatusBadge label={report.setup.status} />
                </div>
              </div>
              <div className="flex items-center justify-between gap-2 text-[11px] pb-1 border-b border-[#15223D]">
                <div className="flex items-center gap-1.5">
                  <span className="text-slate-400">Geometry:</span>
                  <StatusBadge label={report.setup.geometryStatus} />
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="text-slate-400">R:R (1:{report.setup.configuredRiskReward}):</span>
                  <StatusBadge label={report.setup.riskRewardStatus} />
                </div>
              </div>
              {report.setup.validGeometry ? (
                <>
                  <div className="flex justify-between"><span className="text-slate-400">Reference Entry</span><span className="tabular text-teal-300">{formatPrice(report.setup.referenceEntry)}</span></div>
                  <div className="flex justify-between"><span className="text-slate-400">Invalidation Level</span><span className="tabular text-amber-300">{formatPrice(report.setup.invalidationPrice)}</span></div>
                  <div className="flex justify-between"><span className="text-slate-400">Stop-Loss Reference</span><span className="tabular text-rose-400">{formatPrice(report.setup.stopLossReference)}</span></div>
                  <div className="flex justify-between"><span className="text-slate-400">Target Reference</span><span className="tabular text-emerald-400">{formatPrice(report.setup.targetReference)}</span></div>
                  <div className="flex justify-between"><span className="text-slate-400">Risk / Reward Ratio</span><span className="tabular text-slate-100">1:{formatNumber(report.setup.riskRewardRatio, 2)}</span></div>
                  <div className="flex justify-between"><span className="text-slate-400">Stop Distance (ATR)</span><span className="tabular text-slate-200">{formatNumber(report.setup.atrDistance, 2)}x ATR</span></div>
                  <div className="pt-2 border-t border-[#15223D] space-y-1 text-[11px] text-slate-400">
                    {report.setup.rationale.map((line, i) => <div key={i}>• {line}</div>)}
                  </div>
                  {report.setup.invalidationConditions.length > 0 && (
                    <div className="pt-1.5 border-t border-[#15223D] space-y-0.5 text-[11px] text-amber-300/80">
                      <div className="text-slate-400 font-medium">Invalidation Conditions:</div>
                      {report.setup.invalidationConditions.map((line, i) => <div key={i}>• {line}</div>)}
                    </div>
                  )}
                </>
              ) : (
                <div className="space-y-2 text-slate-400">
                  <p>No valid conditional research setup constructed.</p>
                  {report.setup.rejectionReasons.map((r, i) => (
                    <div key={i} className="p-2 bg-[#080E1A] border border-[#1E2E4A] rounded text-[11px] text-amber-300">
                      {r}
                    </div>
                  ))}
                </div>
              )}
            </section>
          </div>

          {/* 6-Factor Confluence Matrix */}
          <section className="bg-[#0C1425] border border-[#1E2E4A] rounded">
            <div className="px-4 py-3 border-b border-[#1A2844] flex flex-wrap items-center justify-between gap-2 text-xs">
              <div>
                <h2 className="text-sm font-semibold text-slate-100">Explainable 6-Factor Confluence Matrix</h2>
                <div className="text-[11px] text-slate-500 mt-0.5">{report.confluence.note}</div>
              </div>
              <div className="flex items-center gap-3 tabular">
                <span className="text-slate-300">Aligned: {report.confluence.alignedFactors}/{report.confluence.availableFactors}</span>
                <span className="text-slate-400">Conflicts: {report.confluence.conflictingFactors}</span>
                <StatusBadge label={report.confluence.status} />
              </div>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-[#1A2844] text-slate-400 text-left bg-[#0A1120]">
                    <th className="py-2 px-4 font-medium">Factor</th>
                    <th className="py-2 px-3 font-medium">Observed Value</th>
                    <th className="py-2 px-3 font-medium">Direction</th>
                    <th className="py-2 px-3 font-medium">Bullish</th>
                    <th className="py-2 px-3 font-medium">Bearish</th>
                    <th className="py-2 px-4 font-medium">Conflict</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#15223D]">
                  {report.confluence.factors.map((f) => (
                    <tr key={f.id}>
                      <td className="py-2 px-4 font-medium text-slate-200">{f.label}</td>
                      <td className="py-2 px-3 tabular text-slate-300">{f.observedValue}</td>
                      <td className="py-2 px-3"><StatusBadge label={f.direction} /></td>
                      <td className="py-2 px-3 text-slate-300">{f.bullishAligned ? 'Yes' : 'No'}</td>
                      <td className="py-2 px-3 text-slate-300">{f.bearishAligned ? 'Yes' : 'No'}</td>
                      <td className="py-2 px-4">
                        <StatusBadge label={f.conflict ? 'CONFLICT' : 'CLEAR'} tone={f.conflict ? 'fail' : 'pass'} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* 13-Check Independent Research Verification */}
          <section className="bg-[#0C1425] border border-[#1E2E4A] rounded">
            <div className="px-4 py-3 border-b border-[#1A2844] flex flex-wrap items-center justify-between gap-2 text-xs">
              <div>
                <h2 className="text-sm font-semibold text-slate-100">Independent Research Verification (Deterministic Recheck)</h2>
                <div className="text-[11px] text-slate-400 tabular mt-0.5">
                  ID: {report.verification.verificationId} · Snapshot: {report.verification.inputSnapshotRef} · signal_approved: {String(report.verification.signal_approved)} · execution_enabled: {String(report.verification.execution_enabled)}
                </div>
              </div>
              <StatusBadge label={report.verification.overallStatus} />
            </div>
            <div className="divide-y divide-[#15223D] text-xs">
              {report.verification.checks.map((chk) => (
                <div key={chk.id} className="px-4 py-2.5 flex items-start justify-between gap-3">
                  <div>
                    <div className="font-medium text-slate-200">{chk.label}</div>
                    <div className="text-[11px] text-slate-400 mt-0.5">{chk.detail}</div>
                  </div>
                  <StatusBadge label={chk.status} />
                </div>
              ))}
            </div>
            <div className="px-4 py-3 bg-[#0A1120] border-t border-[#1A2844] text-[11px] text-slate-400">
              {report.verification.disclaimer}
            </div>
          </section>
        </div>
      )}
    </div>
  );
};

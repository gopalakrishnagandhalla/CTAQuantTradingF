import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { CandlestickChart } from '../components/CandlestickChart.tsx';
import { TradingViewChart } from '../components/TradingViewChart.tsx';
import { StatusBadge } from '../components/StatusBadge.tsx';
import { useAppState } from '../context/AppContext.tsx';
import {
  SUPPORTED_EXCHANGES,
  type ExchangeId,
  type MarketDataBundle,
  type OhlcvCandle,
  type PublishedResearchSignal,
  type Timeframe,
  type UserSettings,
} from '../types/market.ts';
import { api } from '../utils/api.ts';
import { mergeAndNormalizeCandles } from '../utils/tradingChartMath.ts';
import {
  formatAgeMs,
  formatBps,
  formatNumber,
  formatPrice,
  formatTimestamp,
  formatUsdCompact,
  formatUtcIso,
} from '../utils/format.ts';

function extractCanonicalAsset(sym: string): string {
  return sym.toUpperCase().trim().replace(/-?USDT(-SWAP)?$/, '');
}

interface MarketDataPageProps {
  initialExchange: ExchangeId;
  initialSymbol: string;
  settings: UserSettings;
  onOpenAnalysis: (exchange: ExchangeId, symbol: string) => void;
}

const TIMEFRAMES: Timeframe[] = ['3m', '5m', '15m', '1h', '4h', '1d', '1w'];

const DEFAULT_SYMBOL_FOR_EXCHANGE: Record<ExchangeId, string> = {
  binance: 'BTCUSDT',
  bybit: 'BTCUSDT',
  bitget: 'BTCUSDT',
  okx: 'BTC-USDT-SWAP',
};

export const MarketDataPage: React.FC<MarketDataPageProps> = ({
  initialExchange,
  initialSymbol,
  settings,
  onOpenAnalysis,
}) => {
  const { liveTicks, wsConnectionState, subscribeMarketFeed } = useAppState();
  const [exchange, setExchange] = useState<ExchangeId>(initialExchange);
  const [symbol, setSymbol] = useState<string>(initialSymbol);
  const [timeframe, setTimeframe] = useState<Timeframe>(settings.defaultTimeframe);
  const [bundle, setBundle] = useState<MarketDataBundle | null>(null);
  const [historicalCandles, setHistoricalCandles] = useState<OhlcvCandle[]>([]);
  const [hasMoreHistory, setHasMoreHistory] = useState<boolean>(true);
  const [loadingMoreHistory, setLoadingMoreHistory] = useState<boolean>(false);
  const [chartEngine, setChartEngine] = useState<'tradingview' | 'volatility'>('tradingview');
  const [publishedSignals, setPublishedSignals] = useState<PublishedResearchSignal[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setExchange(initialExchange);
    setSymbol(initialSymbol);
  }, [initialExchange, initialSymbol]);

  const fetchBundle = async (ex = exchange, sym = symbol, tf = timeframe) => {
    const clean = sym.trim().toUpperCase();
    if (!clean) {
      setError('Enter a valid exchange symbol.');
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const data = await api.getMarketData(settings.apiBaseUrl, ex, clean, tf, 180);
      setBundle(data);
      setHistoricalCandles([]);
      setHasMoreHistory(data.candles.length >= 20);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Failed to fetch market data');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchBundle(initialExchange, initialSymbol, timeframe);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialExchange, initialSymbol]);

  useEffect(() => {
    let active = true;
    api
      .getPublishedSignals(settings.apiBaseUrl, { limit: 40 })
      .then((res) => {
        if (active) setPublishedSignals(res.signals);
      })
      .catch(() => {
        // Non-fatal if signal store empty
      });
    return () => {
      active = false;
    };
  }, [settings.apiBaseUrl, exchange, symbol]);

  const handleLoadMoreHistory = useCallback(
    async (earliestOpenTimeMs: number) => {
      if (!bundle || loadingMoreHistory || !hasMoreHistory) return;
      setLoadingMoreHistory(true);
      try {
        const res = await api.getMarketDataHistory(
          settings.apiBaseUrl,
          bundle.exchange,
          bundle.exchangeSymbol,
          timeframe,
          earliestOpenTimeMs,
          150
        );
        if (res.candles.length > 0) {
          setHistoricalCandles((prev) => mergeAndNormalizeCandles(res.candles, prev));
        }
        setHasMoreHistory(res.hasMore && res.candles.length > 0);
      } catch {
        setHasMoreHistory(false);
      } finally {
        setLoadingMoreHistory(false);
      }
    },
    [bundle, loadingMoreHistory, hasMoreHistory, settings.apiBaseUrl, timeframe]
  );

  const combinedClosedCandles = useMemo(() => {
    if (!bundle) return [];
    const liveClosed = bundle.candles.filter((c) => c.isClosed);
    return mergeAndNormalizeCandles(historicalCandles, liveClosed);
  }, [bundle, historicalCandles]);

  const assetSignals = useMemo(() => {
    if (!bundle) return [];
    const canonical = (bundle.contract?.canonicalAssetId ?? extractCanonicalAsset(bundle.exchangeSymbol)).toUpperCase();
    return publishedSignals.filter((s) => s.canonicalAssetId.toUpperCase() === canonical);
  }, [bundle, publishedSignals]);

  // Subscribe active symbol & exchange to real-time WebSocket stream
  useEffect(() => {
    const targetExchange = bundle?.exchange ?? exchange;
    const targetAsset = bundle?.contract?.canonicalAssetId ?? extractCanonicalAsset(bundle?.exchangeSymbol ?? symbol);
    if (targetAsset) {
      subscribeMarketFeed(targetAsset, targetExchange);
    }
  }, [bundle?.exchange, bundle?.exchangeSymbol, bundle?.contract?.canonicalAssetId, exchange, symbol, subscribeMarketFeed]);

  const activeCanonical = bundle
    ? bundle.contract?.canonicalAssetId ?? extractCanonicalAsset(bundle.exchangeSymbol)
    : extractCanonicalAsset(symbol);
  const liveTick = bundle ? liveTicks[`${bundle.exchange}:${activeCanonical}`] ?? null : null;
  const effectiveLastPrice = liveTick?.lastPrice ?? bundle?.ticker?.lastPrice ?? null;
  const effectiveBidPrice = liveTick?.bidPrice ?? bundle?.ticker?.bidPrice ?? null;
  const effectiveAskPrice = liveTick?.askPrice ?? bundle?.ticker?.askPrice ?? null;
  const effectiveSpreadBps = liveTick?.spreadBps ?? bundle?.ticker?.spreadBps ?? null;

  return (
    <div className="space-y-5">
      <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="text-lg font-semibold text-slate-100">Multi-Exchange Public Market Data</h1>
              {wsConnectionState === 'connected' && (
                <span className="inline-flex items-center gap-1.5 text-[11px] font-mono text-emerald-300">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                  {liveTick
                    ? liveTick.transport === 'WEBSOCKET'
                      ? 'LIVE WS STREAM'
                      : 'LIVE REST STREAM'
                    : 'WS CONNECTED'}
                </span>
              )}
            </div>
            <p className="text-xs text-slate-400">
              Live WebSocket &amp; verified exchange ticks combined with REST depth, candles, funding, and open interest. Every value displays its exchange source and UTC/local timestamp.
            </p>
          </div>
          {bundle && (
            <button
              type="button"
              onClick={() => onOpenAnalysis(bundle.exchange, bundle.exchangeSymbol)}
              className="px-3 py-1.5 text-xs font-medium bg-[#132038] hover:bg-[#1C2E52] border border-teal-500/40 text-teal-300 rounded cursor-pointer"
            >
              Run Full Analysis Lab
            </button>
          )}
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            fetchBundle();
          }}
          className="flex flex-wrap items-end gap-3 text-xs"
        >
          <div>
            <label className="block text-slate-400 mb-1">Exchange</label>
            <select
              value={exchange}
              onChange={(e) => {
                const nextEx = e.target.value as ExchangeId;
                setExchange(nextEx);
                if (symbol === DEFAULT_SYMBOL_FOR_EXCHANGE[exchange]) {
                  setSymbol(DEFAULT_SYMBOL_FOR_EXCHANGE[nextEx]);
                }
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
            <label className="block text-slate-400 mb-1">Exchange Symbol</label>
            <input
              type="text"
              value={symbol}
              onChange={(e) => setSymbol(e.target.value.toUpperCase())}
              placeholder="BTCUSDT or BTC-USDT-SWAP"
              className="w-full px-3 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular focus:outline-none focus:border-teal-500"
            />
          </div>
          <div>
            <label className="block text-slate-400 mb-1">Timeframe</label>
            <div className="inline-flex bg-[#080E1A] border border-[#1E2E4A] rounded p-0.5">
              {TIMEFRAMES.map((tf) => (
                <button
                  key={tf}
                  type="button"
                  onClick={() => {
                    setTimeframe(tf);
                    fetchBundle(exchange, symbol, tf);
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
          <button
            type="submit"
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-4 py-1.5 bg-teal-600 hover:bg-teal-500 disabled:opacity-50 text-slate-950 font-semibold rounded cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            {loading ? 'Fetching...' : 'Fetch REST Snapshot'}
          </button>
        </form>
      </div>

      {error && (
        <div className="bg-rose-950/40 border border-rose-500/40 text-rose-200 rounded p-3 text-xs">{error}</div>
      )}

      {bundle && bundle.providerErrors.length > 0 && (
        <div className="bg-amber-950/35 border border-amber-500/40 text-amber-200 rounded p-3 text-xs space-y-1">
          <div className="font-semibold">Provider / Endpoint Errors</div>
          {bundle.providerErrors.map((err, i) => (
            <div key={i}>{err}</div>
          ))}
        </div>
      )}

      {bundle && (
        <>
          {/* Ticker + Funding + OI Metrics */}
          <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-6 gap-3 text-xs">
            <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3">
              <div className="flex items-center justify-between gap-1 text-slate-400">
                <span>Last / Mark Price</span>
                {liveTick && (
                  <span className="text-[10px] font-mono text-emerald-300">
                    {liveTick.transport === 'WEBSOCKET' ? 'WS' : 'LIVE'}
                  </span>
                )}
              </div>
              <div className="mt-1 text-lg font-semibold tabular text-slate-100">
                {formatPrice(effectiveLastPrice)}
              </div>
              <div className="text-[11px] text-slate-400 tabular mt-1">
                {liveTick
                  ? `Tick: ${formatTimestamp(liveTick.receivedAt, settings.timezone)}`
                  : `Mark: ${formatPrice(bundle.ticker?.markPrice)} · Idx: ${formatPrice(bundle.ticker?.indexPrice)}`}
              </div>
            </div>
            <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3">
              <div className="text-slate-400">Bid / Ask</div>
              <div className="mt-1 text-sm font-semibold tabular text-slate-100">
                {formatPrice(effectiveBidPrice)} / {formatPrice(effectiveAskPrice)}
              </div>
              <div className="text-[11px] text-slate-400 tabular mt-1">
                Spread: {formatBps(effectiveSpreadBps)}
              </div>
            </div>
            <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3">
              <div className="text-slate-400">24h Quote Volume</div>
              <div className="mt-1 text-lg font-semibold tabular text-slate-100">
                {formatUsdCompact(bundle.ticker?.volume24hQuote)}
              </div>
              <div className="text-[11px] text-slate-500 tabular mt-1">
                Base: {formatNumber(bundle.ticker?.volume24hBase, 2)}
              </div>
            </div>
            <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3">
              <div className="text-slate-400">Latest Funding Rate</div>
              <div className="mt-1 text-lg font-semibold tabular text-slate-100">
                {bundle.funding?.fundingRate !== null && bundle.funding?.fundingRate !== undefined
                  ? `${(bundle.funding.fundingRate * 10000).toFixed(2)} bps`
                  : 'Not Available'}
              </div>
              <div className="text-[11px] text-slate-500 tabular mt-1">
                Next: {formatTimestamp(bundle.funding?.nextFundingTime, settings.timezone)}
                {bundle.funding?.fundingIntervalHours ? ` (${bundle.funding.fundingIntervalHours}h)` : ''}
              </div>
            </div>
            <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3">
              <div className="text-slate-400">Open Interest</div>
              <div className="mt-1 text-lg font-semibold tabular text-slate-100">
                {bundle.openInterest?.openInterestBase !== null && bundle.openInterest?.openInterestBase !== undefined
                  ? `${formatNumber(bundle.openInterest.openInterestBase, 2)} ${bundle.contract?.baseCurrency ?? 'BASE'}`
                  : 'Not Available'}
              </div>
              <div className="text-[11px] text-slate-500 tabular mt-1">
                Unit: {bundle.openInterest?.unit ?? 'N/A'}
                {bundle.openInterest?.openInterestNotionalUsd !== null &&
                bundle.openInterest?.openInterestNotionalUsd !== undefined
                  ? ` · ${formatUsdCompact(bundle.openInterest.openInterestNotionalUsd)}`
                  : ''}
              </div>
            </div>
            <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3">
              <div className="text-slate-400">Snapshot Freshness</div>
              <div className="mt-1 text-lg font-semibold tabular text-slate-100">
                {formatAgeMs(bundle.dataFreshnessMs)}
              </div>
              <div className="text-[10px] text-slate-500 tabular mt-1" title={formatUtcIso(bundle.requestTimestamp)}>
                {formatTimestamp(bundle.requestTimestamp, settings.timezone)}
              </div>
            </div>
          </div>

          {/* Interactive Chart View Selector */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="inline-flex bg-[#080E1A] border border-[#1E2E4A] rounded p-0.5">
              <button
                type="button"
                onClick={() => setChartEngine('tradingview')}
                className={`px-3 py-1 rounded cursor-pointer ${
                  chartEngine === 'tradingview'
                    ? 'bg-teal-600 text-slate-950 font-semibold'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Interactive Pro Chart (TradingView)
              </button>
              <button
                type="button"
                onClick={() => setChartEngine('volatility')}
                className={`px-3 py-1 rounded cursor-pointer ${
                  chartEngine === 'volatility'
                    ? 'bg-teal-600 text-slate-950 font-semibold'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Volatility &amp; StdDev Thresholds
              </button>
            </div>
            <div className="text-[11px] text-slate-400 tabular">
              Timeframes supported by all 4 exchanges: 3m, 5m, 15m, 1h, 4h, 1d, 1w
            </div>
          </div>

          {chartEngine === 'tradingview' ? (
            <TradingViewChart
              candles={combinedClosedCandles}
              formingCandle={bundle.candles.find((c) => !c.isClosed) ?? null}
              liveTick={liveTick}
              exchange={bundle.exchange}
              symbol={bundle.exchangeSymbol}
              timeframe={timeframe}
              wsConnectionState={wsConnectionState}
              activeSignals={assetSignals}
              timezone={settings.timezone}
              height={460}
              hasMoreHistory={hasMoreHistory}
              loadingMoreHistory={loadingMoreHistory}
              onLoadMoreHistory={handleLoadMoreHistory}
              onCandleClosed={() => {
                if (!loading) void fetchBundle(bundle.exchange, bundle.exchangeSymbol, timeframe);
              }}
              onSelectSignal={() => onOpenAnalysis(bundle.exchange, bundle.exchangeSymbol)}
            />
          ) : (
            <CandlestickChart
              candles={combinedClosedCandles}
              formingCandle={bundle.candles.find((c) => !c.isClosed) ?? null}
              liveTick={liveTick}
              timeframe={timeframe}
              wsConnectionState={wsConnectionState}
              titleLabel={`${bundle.exchangeSymbol} · ${bundle.exchange.toUpperCase()} · ${timeframe}`}
              onCandleClosed={() => {
                if (!loading) void fetchBundle(bundle.exchange, bundle.exchangeSymbol, timeframe);
              }}
              timezone={settings.timezone}
              height={380}
            />
          )}

          {/* Order Book + Contract Metadata */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
            <div className="lg:col-span-2 bg-[#0C1425] border border-[#1E2E4A] rounded">
              <div className="px-4 py-3 border-b border-[#1A2844] flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="font-semibold text-slate-100">Order Book Depth (Top 15 Visible Levels)</div>
                <div className="flex items-center gap-2 text-slate-400 tabular">
                  <span>Unit: {bundle.orderBook?.quantityUnit ?? 'N/A'}</span>
                  <span>·</span>
                  <span>Multiplier: {bundle.orderBook?.contractMultiplier ?? 'Unverified'}</span>
                  <StatusBadge label={bundle.orderBook?.quantityNormalized ? 'NORMALIZED' : 'UNVERIFIED'} tone={bundle.orderBook?.quantityNormalized ? 'pass' : 'fail'} />
                </div>
              </div>
              {!bundle.orderBook ? (
                <div className="p-6 text-xs text-slate-400">Order book snapshot unavailable.</div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-[#1A2844] text-xs">
                  <div>
                    <div className="px-3 py-2 bg-[#0A1120] text-emerald-400 font-medium border-b border-[#1A2844]">
                      Bids (Short-Side Liquidity)
                    </div>
                    <table className="w-full tabular">
                      <thead>
                        <tr className="text-slate-500 border-b border-[#15223D]">
                          <th className="py-1.5 px-3 text-left font-normal">Price</th>
                          <th className="py-1.5 px-3 text-right font-normal">Base Qty</th>
                          <th className="py-1.5 px-3 text-right font-normal">Quote USDT</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#111C33]">
                        {bundle.orderBook.bids.slice(0, 15).map((lvl, idx) => (
                          <tr key={idx}>
                            <td className="py-1 px-3 text-emerald-400">{formatPrice(lvl.price)}</td>
                            <td className="py-1 px-3 text-right text-slate-300">
                              {lvl.baseQuantity !== null ? formatNumber(lvl.baseQuantity, 4) : 'Blocked'}
                            </td>
                            <td className="py-1 px-3 text-right text-slate-300">
                              {lvl.quoteNotional !== null ? formatUsdCompact(lvl.quoteNotional) : 'Blocked'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <div>
                    <div className="px-3 py-2 bg-[#0A1120] text-rose-400 font-medium border-b border-[#1A2844]">
                      Asks (Long-Side Liquidity)
                    </div>
                    <table className="w-full tabular">
                      <thead>
                        <tr className="text-slate-500 border-b border-[#15223D]">
                          <th className="py-1.5 px-3 text-left font-normal">Price</th>
                          <th className="py-1.5 px-3 text-right font-normal">Base Qty</th>
                          <th className="py-1.5 px-3 text-right font-normal">Quote USDT</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#111C33]">
                        {bundle.orderBook.asks.slice(0, 15).map((lvl, idx) => (
                          <tr key={idx}>
                            <td className="py-1 px-3 text-rose-400">{formatPrice(lvl.price)}</td>
                            <td className="py-1 px-3 text-right text-slate-300">
                              {lvl.baseQuantity !== null ? formatNumber(lvl.baseQuantity, 4) : 'Blocked'}
                            </td>
                            <td className="py-1 px-3 text-right text-slate-300">
                              {lvl.quoteNotional !== null ? formatUsdCompact(lvl.quoteNotional) : 'Blocked'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>

            <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-2.5 text-xs">
              <div className="font-semibold text-slate-100 pb-2 border-b border-[#1A2844]">
                Verified Contract Specification
              </div>
              {!bundle.contract ? (
                <div className="text-amber-300">
                  Contract metadata not found in active perpetual universe for {bundle.exchange.toUpperCase()} {bundle.exchangeSymbol}.
                </div>
              ) : (
                <dl className="space-y-2">
                  <div className="flex justify-between">
                    <dt className="text-slate-400">Status</dt>
                    <dd><StatusBadge label={bundle.contract.verified ? 'VERIFIED' : 'UNVERIFIED'} /></dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-slate-400">Canonical Asset</dt>
                    <dd className="tabular text-slate-100">{bundle.contract.canonicalAssetId ?? 'Unmapped'}</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-slate-400">Quantity Unit</dt>
                    <dd className="tabular text-slate-100">{bundle.contract.quantityUnit}</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-slate-400">Contract Multiplier</dt>
                    <dd className="tabular text-slate-100">{bundle.contract.contractMultiplier ?? 'Unverified'}</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-slate-400">Tick Size</dt>
                    <dd className="tabular text-slate-100">{bundle.contract.tickSize ?? 'N/A'}</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-slate-400">Quantity Step</dt>
                    <dd className="tabular text-slate-100">{bundle.contract.quantityStep ?? 'N/A'}</dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-slate-400">Min / Max Qty</dt>
                    <dd className="tabular text-slate-100">
                      {bundle.contract.minOrderQty ?? 'N/A'} / {bundle.contract.maxOrderQty ?? 'N/A'}
                    </dd>
                  </div>
                  <div className="flex justify-between">
                    <dt className="text-slate-400">Min Notional</dt>
                    <dd className="tabular text-slate-100">{bundle.contract.minNotional ?? 'N/A'}</dd>
                  </div>
                  <div className="pt-2 border-t border-[#1A2844] text-[11px] text-slate-500">
                    Source: {bundle.contract.source}
                  </div>
                </dl>
              )}
            </div>
          </div>

          {/* Endpoint Provenance & Timestamps Table */}
          <div className="bg-[#0C1425] border border-[#1E2E4A] rounded overflow-hidden">
            <div className="px-4 py-3 border-b border-[#1A2844] flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="font-semibold text-slate-100">Provider Source & Timestamp Audit</div>
              <span className="text-slate-400 tabular">Mode: {bundle.mode}</span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-[#1A2844] text-slate-400 text-left bg-[#0A1120]">
                    <th className="py-2 px-4 font-medium">Feed</th>
                    <th className="py-2 px-3 font-medium">Status</th>
                    <th className="py-2 px-3 font-medium">Official Source Endpoint</th>
                    <th className="py-2 px-3 font-medium text-right">Exchange Timestamp</th>
                    <th className="py-2 px-4 font-medium text-right">Fetched At ({settings.timezone})</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#15223D] tabular">
                  {[
                    {
                      feed: 'Contract Spec',
                      ok: Boolean(bundle.contract?.verified),
                      source: bundle.contract?.source ?? 'Not found',
                      exchTs: null as number | null,
                      fetched: bundle.contract?.fetchedAt ?? null,
                    },
                    {
                      feed: 'Ticker',
                      ok: Boolean(bundle.ticker),
                      source: bundle.ticker?.source ?? 'Unavailable',
                      exchTs: bundle.ticker?.exchangeTimestamp ?? null,
                      fetched: bundle.ticker?.fetchedAt ?? null,
                    },
                    {
                      feed: 'OHLCV Candles',
                      ok: bundle.candles.length > 0,
                      source: `${bundle.exchange.toUpperCase()} (${bundle.candles.filter((c) => c.isClosed).length} closed / ${bundle.candles.length} total)`,
                      exchTs: bundle.candles.length > 0 ? bundle.candles[bundle.candles.length - 1].closeTime : null,
                      fetched: bundle.requestTimestamp,
                    },
                    {
                      feed: 'Order Book',
                      ok: Boolean(bundle.orderBook && bundle.orderBook.quantityNormalized),
                      source: bundle.orderBook?.source ?? 'Unavailable',
                      exchTs: bundle.orderBook?.exchangeTimestamp ?? null,
                      fetched: bundle.orderBook?.fetchedAt ?? null,
                    },
                    {
                      feed: 'Funding Rate',
                      ok: bundle.funding?.fundingRate !== null && bundle.funding?.fundingRate !== undefined,
                      source: bundle.funding?.source ?? 'Unavailable',
                      exchTs: bundle.funding?.exchangeTimestamp ?? null,
                      fetched: bundle.funding?.fetchedAt ?? null,
                    },
                    {
                      feed: 'Open Interest',
                      ok: bundle.openInterest?.openInterestBase !== null && bundle.openInterest?.openInterestBase !== undefined,
                      source: bundle.openInterest?.source ?? 'Unavailable',
                      exchTs: bundle.openInterest?.exchangeTimestamp ?? null,
                      fetched: bundle.openInterest?.fetchedAt ?? null,
                    },
                  ].map((row) => (
                    <tr key={row.feed} className="hover:bg-[#111C33]">
                      <td className="py-2 px-4 font-medium text-slate-200">{row.feed}</td>
                      <td className="py-2 px-3">
                        <StatusBadge label={row.ok ? 'AVAILABLE' : 'UNAVAILABLE'} tone={row.ok ? 'pass' : 'fail'} />
                      </td>
                      <td className="py-2 px-3 text-slate-400">{row.source}</td>
                      <td className="py-2 px-3 text-right text-slate-300">
                        {formatTimestamp(row.exchTs, settings.timezone)}
                      </td>
                      <td className="py-2 px-4 text-right text-slate-400" title={row.fetched ? formatUtcIso(row.fetched) : undefined}>
                        {formatTimestamp(row.fetched, settings.timezone)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </div>
  );
};

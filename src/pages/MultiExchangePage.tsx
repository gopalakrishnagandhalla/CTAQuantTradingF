import React, { useEffect, useState } from 'react';
import { GitCompare, Star } from 'lucide-react';
import { StatusBadge } from '../components/StatusBadge.tsx';
import {
  EXCHANGE_LABELS,
  type ExchangeId,
  type MultiExchangeComparisonReport,
  type UserSettings,
} from '../types/market.ts';
import { api } from '../utils/api.ts';
import {
  formatAgeMs,
  formatBps,
  formatNumber,
  formatPrice,
  formatTimestamp,
  formatUsdCompact,
} from '../utils/format.ts';

interface MultiExchangePageProps {
  initialAsset: string;
  settings: UserSettings;
  onOpenAnalysis: (exchange: ExchangeId, symbol: string) => void;
  onAddToWatchlist: (exchange: ExchangeId, symbol: string, canonical: string) => void;
}

const QUICK_ASSETS = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'LINK', 'ARB', 'OP'];

export const MultiExchangePage: React.FC<MultiExchangePageProps> = ({
  initialAsset,
  settings,
  onOpenAnalysis,
  onAddToWatchlist,
}) => {
  const [asset, setAsset] = useState(initialAsset);
  const [report, setReport] = useState<MultiExchangeComparisonReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);

  useEffect(() => {
    setAsset(initialAsset);
  }, [initialAsset]);

  const compare = async (target = asset) => {
    const clean = target.trim().toUpperCase();
    if (!clean) {
      setError('Enter a canonical asset symbol (e.g., BTC, ETH, SOL).');
      return;
    }
    setLoading(true);
    setError(null);
    setActionMessage(null);
    try {
      const res = await api.compareMultiExchange(
        settings.apiBaseUrl,
        clean,
        Math.max(settings.maxOrderBookAgeSec, 5)
      );
      setReport(res);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Multi-exchange comparison failed');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    compare(initialAsset);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialAsset]);

  return (
    <div className="space-y-5">
      <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-3">
        <div>
          <h1 className="text-lg font-semibold text-slate-100">Multi-Exchange Intelligence</h1>
          <p className="text-xs text-slate-400 mt-0.5">
            Side-by-side comparison of the same canonical asset across Binance, Bybit, Bitget, and OKX. Open interest and order-book depths are only compared when converted to verified base/USDT units.
          </p>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            compare();
          }}
          className="flex flex-wrap items-center gap-3 text-xs"
        >
          <input
            type="text"
            value={asset}
            onChange={(e) => setAsset(e.target.value.toUpperCase())}
            placeholder="Canonical asset (e.g. BTC)"
            className="px-3 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular w-44 focus:outline-none focus:border-teal-500"
          />
          <button
            type="submit"
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-4 py-1.5 bg-teal-600 hover:bg-teal-500 disabled:opacity-50 text-slate-950 font-semibold rounded cursor-pointer"
          >
            <GitCompare className="w-3.5 h-3.5" />
            {loading ? 'Comparing...' : 'Compare 4 Exchanges'}
          </button>
          <div className="flex flex-wrap items-center gap-1.5 ml-auto">
            {QUICK_ASSETS.map((sym) => (
              <button
                key={sym}
                type="button"
                onClick={() => {
                  setAsset(sym);
                  compare(sym);
                }}
                className={`px-2 py-1 rounded text-[11px] border cursor-pointer tabular ${
                  asset === sym
                    ? 'bg-teal-600/20 border-teal-500/40 text-teal-300'
                    : 'bg-[#080E1A] border-[#1E2E4A] text-slate-400 hover:text-slate-100'
                }`}
              >
                {sym}
              </button>
            ))}
          </div>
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

      {report && (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 text-xs">
            <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3.5">
              <div className="text-slate-400">Canonical Asset</div>
              <div className="mt-1 text-xl font-semibold text-slate-100">{report.canonicalAssetId}</div>
            </div>
            <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3.5">
              <div className="text-slate-400">Min / Max Last Price</div>
              <div className="mt-1 text-sm font-semibold tabular text-slate-100">
                {formatPrice(report.minPrice)} / {formatPrice(report.maxPrice)}
              </div>
            </div>
            <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3.5">
              <div className="text-slate-400">Cross-Exchange Dispersion</div>
              <div className="mt-1 text-xl font-semibold tabular text-teal-300">
                {formatBps(report.priceDispersionBps)}
              </div>
            </div>
            <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3.5">
              <div className="text-slate-400">Snapshot Time</div>
              <div className="mt-1 text-sm font-semibold tabular text-slate-200">
                {formatTimestamp(report.comparedAt, settings.timezone)}
              </div>
            </div>
          </div>

          {report.highlights.length > 0 && (
            <div className="bg-amber-950/25 border border-amber-500/35 rounded p-3.5 text-xs text-amber-200 space-y-1">
              <div className="font-semibold">Detected Cross-Exchange Discrepancies & Provider Notes</div>
              {report.highlights.map((h, i) => (
                <div key={i}>• {h}</div>
              ))}
            </div>
          )}

          <div className="bg-[#0C1425] border border-[#1E2E4A] rounded overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-[#1A2844] text-slate-400 text-left bg-[#0A1120]">
                    <th className="py-2.5 px-3 font-medium">Exchange</th>
                    <th className="py-2.5 px-3 font-medium">Contract</th>
                    <th className="py-2.5 px-3 font-medium text-right">Last Price</th>
                    <th className="py-2.5 px-3 font-medium text-right">Spread</th>
                    <th className="py-2.5 px-3 font-medium text-right">Ask Depth</th>
                    <th className="py-2.5 px-3 font-medium text-right">Bid Depth</th>
                    <th className="py-2.5 px-3 font-medium text-right">24h Quote Vol</th>
                    <th className="py-2.5 px-3 font-medium text-right">OI (Base)</th>
                    <th className="py-2.5 px-3 font-medium text-right">Funding</th>
                    <th className="py-2.5 px-3 font-medium">Status / Age</th>
                    <th className="py-2.5 px-3 font-medium text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#15223D]">
                  {report.rows.map((r) => (
                    <tr key={r.exchange} className="hover:bg-[#111C33]">
                      <td className="py-3 px-3 font-medium text-slate-100 whitespace-nowrap">
                        {EXCHANGE_LABELS[r.exchange]}
                      </td>
                      <td className="py-3 px-3 tabular text-slate-300">
                        {r.exchangeSymbol ?? 'Unmapped'}
                      </td>
                      <td className="py-3 px-3 tabular text-right text-slate-100 font-medium">
                        {formatPrice(r.lastPrice)}
                      </td>
                      <td className="py-3 px-3 tabular text-right text-slate-300">{formatBps(r.spreadBps)}</td>
                      <td className="py-3 px-3 tabular text-right text-slate-300">
                        {formatUsdCompact(r.askDepthUsdt)}
                      </td>
                      <td className="py-3 px-3 tabular text-right text-slate-300">
                        {formatUsdCompact(r.bidDepthUsdt)}
                      </td>
                      <td className="py-3 px-3 tabular text-right text-slate-300">
                        {formatUsdCompact(r.volume24hQuote)}
                      </td>
                      <td className="py-3 px-3 tabular text-right text-slate-300">
                        {r.openInterestComparable ? (
                          formatNumber(r.openInterestBase, 2)
                        ) : (
                          <span className="text-amber-400/90 text-[11px]">Incomparable</span>
                        )}
                      </td>
                      <td className="py-3 px-3 tabular text-right text-slate-300">
                        {r.fundingRateBps !== null ? formatBps(r.fundingRateBps) : <span className="text-slate-500">Unavailable</span>}
                      </td>
                      <td className="py-3 px-3">
                        {r.error ? (
                          <div className="space-y-1">
                            <StatusBadge label="UNAVAILABLE" />
                            <div className="text-[10px] text-rose-400 max-w-[180px] truncate" title={r.error}>
                              {r.error}
                            </div>
                          </div>
                        ) : r.stale ? (
                          <StatusBadge label={`STALE (${formatAgeMs(r.dataAgeMs)})`} tone="warn" />
                        ) : (
                          <StatusBadge label={`OK · ${formatAgeMs(r.dataAgeMs)}`} tone="pass" />
                        )}
                      </td>
                      <td className="py-3 px-3 text-right whitespace-nowrap space-x-1.5">
                        {r.exchangeSymbol && (
                          <>
                            <button
                              type="button"
                              onClick={() => {
                                onAddToWatchlist(r.exchange, r.exchangeSymbol!, report.canonicalAssetId);
                                setActionMessage(`Added ${r.exchangeSymbol} (${r.exchange.toUpperCase()}) to Watchlist.`);
                              }}
                              title="Add to Watchlist"
                              className="p-1.5 bg-[#132038] hover:bg-[#1B2C4D] border border-[#243656] text-amber-400 rounded cursor-pointer align-middle"
                            >
                              <Star className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => onOpenAnalysis(r.exchange, r.exchangeSymbol!)}
                              className="px-2.5 py-1 text-[11px] bg-teal-600/20 hover:bg-teal-600/30 border border-teal-500/40 text-teal-300 rounded cursor-pointer whitespace-nowrap align-middle"
                            >
                              Analyze
                            </button>
                          </>
                        )}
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

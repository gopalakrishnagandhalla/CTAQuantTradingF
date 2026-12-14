import React, { useMemo, useState } from 'react';
import { Plus, Search, Star, Trash2 } from 'lucide-react';
import { ConfirmDialog } from '../components/ConfirmDialog.tsx';
import {
  SUPPORTED_EXCHANGES,
  type ExchangeId,
  type PrimaryTimeframe,
  type UserSettings,
  type WatchlistItem,
} from '../types/market.ts';
import { formatTimestamp } from '../utils/format.ts';

interface WatchlistPageProps {
  items: WatchlistItem[];
  settings: UserSettings;
  onAdd: (item: Omit<WatchlistItem, 'id' | 'addedAt' | 'storageType'>) => void;
  onRemove: (id: string) => void;
  onToggleFavourite: (id: string) => void;
  onUpdateTimeframe: (id: string, timeframe: PrimaryTimeframe) => void;
  onUpdateExchange: (id: string, exchange: ExchangeId) => void;
  onOpenAnalysis: (exchange: ExchangeId, symbol: string) => void;
  onOpenMarketData: (exchange: ExchangeId, symbol: string) => void;
  onCompareAsset: (canonicalAssetId: string) => void;
}

const TIMEFRAMES: PrimaryTimeframe[] = ['5m', '15m', '1h', '4h', '1d'];

export const WatchlistPage: React.FC<WatchlistPageProps> = ({
  items,
  settings,
  onAdd,
  onRemove,
  onToggleFavourite,
  onUpdateTimeframe,
  onUpdateExchange,
  onOpenAnalysis,
  onOpenMarketData,
  onCompareAsset,
}) => {
  const [canonicalAssetId, setCanonicalAssetId] = useState('BTC');
  const [exchange, setExchange] = useState<ExchangeId>('bybit');
  const [exchangeSymbol, setExchangeSymbol] = useState('BTCUSDT');
  const [timeframe, setTimeframe] = useState<PrimaryTimeframe>(settings.defaultTimeframe);
  const [search, setSearch] = useState('');
  const [onlyFavourites, setOnlyFavourites] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<WatchlistItem | null>(null);

  const filtered = useMemo(() => {
    const q = search.trim().toUpperCase();
    return items
      .filter((item) => {
        if (onlyFavourites && !item.favourite) return false;
        if (
          q &&
          !item.canonicalAssetId.includes(q) &&
          !item.exchangeSymbol.includes(q) &&
          !item.exchange.toUpperCase().includes(q)
        ) {
          return false;
        }
        return true;
      })
      .sort((a, b) => Number(b.favourite) - Number(a.favourite));
  }, [items, search, onlyFavourites]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const sym = exchangeSymbol.trim().toUpperCase();
    const asset = canonicalAssetId.trim().toUpperCase();
    if (!sym || !asset) {
      setFormError('Both canonical asset ID and exchange symbol are required.');
      return;
    }
    setFormError(null);
    onAdd({
      canonicalAssetId: asset,
      exchange,
      exchangeSymbol: sym,
      timeframe,
      favourite: false,
    });
  };

  return (
    <div className="space-y-5">
      <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h1 className="text-lg font-semibold text-slate-100">Watchlist</h1>
            <p className="text-xs text-slate-400">
              Stored in browser-local storage (not a durable server database). Track verified contracts for rapid Analysis Lab and Market Data inspection.
            </p>
          </div>
          <span className="text-[11px] text-amber-300 font-mono">Storage: Browser-Local</span>
        </div>

        <form onSubmit={handleSubmit} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 text-xs items-end">
          <div>
            <label className="block text-slate-400 mb-1">Canonical Asset</label>
            <input
              type="text"
              value={canonicalAssetId}
              onChange={(e) => setCanonicalAssetId(e.target.value.toUpperCase())}
              placeholder="BTC"
              className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
            />
          </div>
          <div>
            <label className="block text-slate-400 mb-1">Exchange</label>
            <select
              value={exchange}
              onChange={(e) => {
                const next = e.target.value as ExchangeId;
                setExchange(next);
                setExchangeSymbol(next === 'okx' ? `${canonicalAssetId}-USDT-SWAP` : `${canonicalAssetId}USDT`);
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
            <label className="block text-slate-400 mb-1">Exchange Symbol</label>
            <input
              type="text"
              value={exchangeSymbol}
              onChange={(e) => setExchangeSymbol(e.target.value.toUpperCase())}
              placeholder="BTCUSDT"
              className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular"
            />
          </div>
          <div>
            <label className="block text-slate-400 mb-1">Primary Timeframe</label>
            <select
              value={timeframe}
              onChange={(e) => setTimeframe(e.target.value as PrimaryTimeframe)}
              className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
            >
              {TIMEFRAMES.map((tf) => (
                <option key={tf} value={tf}>
                  {tf}
                </option>
              ))}
            </select>
          </div>
          <button
            type="submit"
            className="inline-flex items-center justify-center gap-1.5 px-4 py-1.5 bg-teal-600 hover:bg-teal-500 text-slate-950 font-semibold rounded cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" /> Add Instrument
          </button>
        </form>
        {formError && <div className="text-xs text-rose-400">{formError}</div>}
      </div>

      {/* Filter Bar */}
      <div className="flex flex-wrap items-center gap-3 text-xs">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-2.5" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search watchlist..."
            className="w-full pl-8 pr-3 py-1.5 bg-[#0C1425] border border-[#1E2E4A] rounded text-slate-100"
          />
        </div>
        <button
          type="button"
          onClick={() => setOnlyFavourites((v) => !v)}
          className={`px-3 py-1.5 rounded border cursor-pointer ${
            onlyFavourites
              ? 'bg-amber-500/15 border-amber-500/40 text-amber-300'
              : 'bg-[#0C1425] border-[#1E2E4A] text-slate-300'
          }`}
        >
          Favourites Only
        </button>
      </div>

      {/* List */}
      <div className="bg-[#0C1425] border border-[#1E2E4A] rounded overflow-hidden">
        {filtered.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-400">
            Watchlist is empty. Add an instrument above or directly from Analysis Lab.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-[#1A2844] text-slate-400 text-left bg-[#0A1120]">
                  <th className="py-2.5 px-3 w-10">Fav</th>
                  <th className="py-2.5 px-3 font-medium">Canonical</th>
                  <th className="py-2.5 px-3 font-medium">Exchange</th>
                  <th className="py-2.5 px-3 font-medium">Symbol</th>
                  <th className="py-2.5 px-3 font-medium">Timeframe</th>
                  <th className="py-2.5 px-3 font-medium">Added</th>
                  <th className="py-2.5 px-3 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#15223D]">
                {filtered.map((item) => (
                  <tr key={item.id} className="hover:bg-[#111C33]">
                    <td className="py-2.5 px-3">
                      <button
                        type="button"
                        onClick={() => onToggleFavourite(item.id)}
                        aria-label="Toggle favourite"
                        className="cursor-pointer"
                      >
                        <Star
                          className={`w-4 h-4 ${
                            item.favourite ? 'fill-amber-400 text-amber-400' : 'text-slate-600 hover:text-slate-300'
                          }`}
                        />
                      </button>
                    </td>
                    <td className="py-2.5 px-3 font-semibold text-slate-100">{item.canonicalAssetId}</td>
                    <td className="py-2.5 px-3">
                      <select
                        value={item.exchange}
                        onChange={(e) => onUpdateExchange(item.id, e.target.value as ExchangeId)}
                        className="px-2 py-1 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-200 uppercase text-[11px]"
                      >
                        {SUPPORTED_EXCHANGES.map((ex) => (
                          <option key={ex} value={ex}>
                            {ex.toUpperCase()}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td className="py-2.5 px-3 tabular text-slate-200">{item.exchangeSymbol}</td>
                    <td className="py-2.5 px-3">
                      <select
                        value={item.timeframe}
                        onChange={(e) => onUpdateTimeframe(item.id, e.target.value as PrimaryTimeframe)}
                        className="px-2 py-1 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-200 tabular"
                      >
                        {TIMEFRAMES.map((tf) => (
                          <option key={tf} value={tf}>
                            {tf}
                          </option>
                        ))}
                      </select>
                    </td>
                    <td className="py-2.5 px-3 tabular text-slate-400">
                      {formatTimestamp(item.addedAt, settings.timezone)}
                    </td>
                    <td className="py-2.5 px-3 text-right whitespace-nowrap space-x-1.5">
                      <button
                        type="button"
                        onClick={() => onCompareAsset(item.canonicalAssetId)}
                        className="px-2 py-1 text-[11px] bg-[#132038] hover:bg-[#1C2E52] border border-[#243656] text-slate-200 rounded cursor-pointer"
                      >
                        Compare
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpenMarketData(item.exchange, item.exchangeSymbol)}
                        className="px-2 py-1 text-[11px] bg-[#132038] hover:bg-[#1C2E52] border border-[#243656] text-slate-200 rounded cursor-pointer"
                      >
                        Data
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpenAnalysis(item.exchange, item.exchangeSymbol)}
                        className="px-2 py-1 text-[11px] bg-teal-600/20 hover:bg-teal-600/30 border border-teal-500/40 text-teal-300 rounded cursor-pointer"
                      >
                        Analyze
                      </button>
                      <button
                        type="button"
                        onClick={() => setDeleteTarget(item)}
                        aria-label="Remove from watchlist"
                        className="p-1 text-slate-500 hover:text-rose-400 cursor-pointer align-middle"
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
      </div>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title="Remove Watchlist Instrument"
        message={`Remove ${deleteTarget?.exchangeSymbol} (${deleteTarget?.exchange.toUpperCase()}) from your browser-local watchlist?`}
        confirmLabel="Remove"
        destructive
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => {
          if (deleteTarget) onRemove(deleteTarget.id);
          setDeleteTarget(null);
        }}
      />
    </div>
  );
};

import React, { useMemo, useState } from 'react';
import { RefreshCw, Search } from 'lucide-react';
import { StatusBadge } from '../components/StatusBadge.tsx';
import type { DiscoveredAsset, UserSettings } from '../types/market.ts';
import { formatPct, formatPrice, formatTimestamp, formatUsdCompact } from '../utils/format.ts';

interface DiscoveryPageProps {
  assets: DiscoveredAsset[] | null;
  fetchedAt: string | null;
  error: string | null;
  loading: boolean;
  settings: UserSettings;
  onFetch: (forceRefresh: boolean) => void;
  onSelectAssetForCompare: (symbol: string) => void;
}

export const DiscoveryPage: React.FC<DiscoveryPageProps> = ({
  assets,
  fetchedAt,
  error,
  loading,
  settings,
  onFetch,
  onSelectAssetForCompare,
}) => {
  const [search, setSearch] = useState('');
  const [minMcap, setMinMcap] = useState<string>(String(settings.minMarketCapUsd));
  const [maxMcap, setMaxMcap] = useState<string>('');
  const [minVol, setMinVol] = useState<string>('0');
  const [categoryFilter, setCategoryFilter] = useState<string>('ALL');
  const [exclusionView, setExclusionView] = useState<'ALL' | 'ELIGIBLE' | 'EXCLUDED'>('ALL');
  const [sortBy, setSortBy] = useState<'rank' | 'mcap' | 'vol' | 'price'>('rank');
  const [sortAsc, setSortAsc] = useState(true);
  const [page, setPage] = useState(1);
  const pageSize = 25;

  const categories = useMemo(() => {
    const set = new Set<string>();
    (assets ?? []).forEach((a) => set.add(a.category));
    return ['ALL', ...Array.from(set).sort()];
  }, [assets]);

  const filtered = useMemo(() => {
    const list = assets ?? [];
    const q = search.trim().toLowerCase();
    const minM = minMcap !== '' ? Number(minMcap) : null;
    const maxM = maxMcap !== '' ? Number(maxMcap) : null;
    const minV = minVol !== '' ? Number(minVol) : null;

    const out = list.filter((a) => {
      if (q && !a.symbol.toLowerCase().includes(q) && !a.name.toLowerCase().includes(q)) return false;
      if (exclusionView === 'ELIGIBLE' && a.excluded) return false;
      if (exclusionView === 'EXCLUDED' && !a.excluded) return false;
      if (categoryFilter !== 'ALL' && a.category !== categoryFilter) return false;
      if (minM !== null && Number.isFinite(minM) && (a.marketCap === null || a.marketCap < minM)) return false;
      if (maxM !== null && Number.isFinite(maxM) && (a.marketCap === null || a.marketCap > maxM)) return false;
      if (minV !== null && Number.isFinite(minV) && minV > 0 && (a.volume24h === null || a.volume24h < minV)) return false;
      return true;
    });

    out.sort((a, b) => {
      let va = 0;
      let vb = 0;
      if (sortBy === 'rank') {
        va = a.marketCapRank ?? 999999;
        vb = b.marketCapRank ?? 999999;
      } else if (sortBy === 'mcap') {
        va = a.marketCap ?? -1;
        vb = b.marketCap ?? -1;
      } else if (sortBy === 'vol') {
        va = a.volume24h ?? -1;
        vb = b.volume24h ?? -1;
      } else {
        va = a.currentPrice ?? -1;
        vb = b.currentPrice ?? -1;
      }
      return sortAsc ? va - vb : vb - va;
    });

    return out;
  }, [assets, search, minMcap, maxMcap, minVol, categoryFilter, exclusionView, sortBy, sortAsc]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const currentPage = Math.min(page, totalPages);
  const pageItems = filtered.slice((currentPage - 1) * pageSize, currentPage * pageSize);

  const toggleSort = (col: typeof sortBy) => {
    if (sortBy === col) setSortAsc((v) => !v);
    else {
      setSortBy(col);
      setSortAsc(col === 'rank');
    }
  };

  return (
    <div className="space-y-5">
      <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 flex flex-col md:flex-row md:items-center md:justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold text-slate-100">Coin Discovery Engine</h1>
          <p className="text-xs text-slate-400 mt-0.5">
            Public market-cap discovery via CoinGecko. Discovery does NOT grant futures eligibility — contracts must pass Futures Universe & Instrument Mapping verification.
          </p>
          {fetchedAt && (
            <div className="text-[11px] text-slate-500 mt-1 tabular">
              Source: CoinGecko Public API · Last Fetched: {formatTimestamp(fetchedAt, settings.timezone)}
            </div>
          )}
        </div>
        <button
          type="button"
          onClick={() => onFetch(true)}
          disabled={loading}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold bg-teal-600 hover:bg-teal-500 disabled:opacity-50 text-slate-950 rounded cursor-pointer whitespace-nowrap shrink-0"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          {loading ? 'Fetching CoinGecko...' : 'Fetch Discovery Data'}
        </button>
      </div>

      {error && (
        <div className="bg-rose-950/40 border border-rose-500/40 text-rose-200 rounded p-3 text-xs">
          Provider Error: {error}
        </div>
      )}

      {/* Filter Bar */}
      <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3 text-xs">
        <div className="lg:col-span-2">
          <label className="block text-slate-400 mb-1">Symbol or Name</label>
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-2.5" />
            <input
              type="text"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              placeholder="Filter BTC, SOL, ARB..."
              className="w-full pl-8 pr-3 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 focus:outline-none focus:border-teal-500"
            />
          </div>
        </div>
        <div>
          <label className="block text-slate-400 mb-1">Min Market Cap (USD)</label>
          <input
            type="number"
            min={0}
            value={minMcap}
            onChange={(e) => {
              setMinMcap(e.target.value);
              setPage(1);
            }}
            className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular focus:outline-none focus:border-teal-500"
          />
        </div>
        <div>
          <label className="block text-slate-400 mb-1">Max Market Cap (USD)</label>
          <input
            type="number"
            min={0}
            value={maxMcap}
            placeholder="No max"
            onChange={(e) => {
              setMaxMcap(e.target.value);
              setPage(1);
            }}
            className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular focus:outline-none focus:border-teal-500"
          />
        </div>
        <div>
          <label className="block text-slate-400 mb-1">Min 24h Volume (USD)</label>
          <input
            type="number"
            min={0}
            value={minVol}
            onChange={(e) => {
              setMinVol(e.target.value);
              setPage(1);
            }}
            className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 tabular focus:outline-none focus:border-teal-500"
          />
        </div>
        <div>
          <label className="block text-slate-400 mb-1">Category</label>
          <select
            value={categoryFilter}
            onChange={(e) => {
              setCategoryFilter(e.target.value);
              setPage(1);
            }}
            className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 focus:outline-none focus:border-teal-500"
          >
            {categories.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Exclusion segmented control + counts */}
      <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
        <div className="inline-flex bg-[#0C1425] border border-[#1E2E4A] rounded p-0.5">
          {(['ALL', 'ELIGIBLE', 'EXCLUDED'] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              onClick={() => {
                setExclusionView(mode);
                setPage(1);
              }}
              className={`px-3 py-1.5 rounded text-xs font-medium cursor-pointer transition-colors ${
                exclusionView === mode ? 'bg-teal-600 text-slate-950 font-semibold' : 'text-slate-400 hover:text-slate-100'
              }`}
            >
              {mode === 'ALL' ? 'All Discovered' : mode === 'ELIGIBLE' ? 'Non-Excluded' : 'Excluded Only'}
            </button>
          ))}
        </div>
        <div className="text-slate-400 tabular">
          Showing {pageItems.length} of {filtered.length} matching assets ({assets?.length ?? 0} loaded)
        </div>
      </div>

      {/* Discovery Table */}
      <div className="bg-[#0C1425] border border-[#1E2E4A] rounded overflow-hidden">
        {loading && !assets ? (
          <div className="p-8 text-center text-sm text-slate-400">Fetching public asset universe from CoinGecko...</div>
        ) : !assets || assets.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-400">
            No discovery records loaded yet. Click "Fetch Discovery Data" to query CoinGecko.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-[#1A2844] text-slate-400 text-left bg-[#0A1120]">
                  <th className="py-2.5 px-3 font-medium cursor-pointer" onClick={() => toggleSort('rank')}>
                    Rank {sortBy === 'rank' ? (sortAsc ? '↑' : '↓') : ''}
                  </th>
                  <th className="py-2.5 px-3 font-medium">Asset</th>
                  <th className="py-2.5 px-3 font-medium text-right cursor-pointer" onClick={() => toggleSort('price')}>
                    Price {sortBy === 'price' ? (sortAsc ? '↑' : '↓') : ''}
                  </th>
                  <th className="py-2.5 px-3 font-medium text-right">24h %</th>
                  <th className="py-2.5 px-3 font-medium text-right cursor-pointer" onClick={() => toggleSort('mcap')}>
                    Market Cap {sortBy === 'mcap' ? (sortAsc ? '↑' : '↓') : ''}
                  </th>
                  <th className="py-2.5 px-3 font-medium text-right cursor-pointer" onClick={() => toggleSort('vol')}>
                    24h Volume {sortBy === 'vol' ? (sortAsc ? '↑' : '↓') : ''}
                  </th>
                  <th className="py-2.5 px-3 font-medium">Classification</th>
                  <th className="py-2.5 px-3 font-medium">Exclusion Status & Reason</th>
                  <th className="py-2.5 px-3 font-medium text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#15223D]">
                {pageItems.map((asset) => (
                  <tr key={asset.id} className="hover:bg-[#111C33] transition-colors">
                    <td className="py-2.5 px-3 tabular text-slate-400">#{asset.marketCapRank ?? '—'}</td>
                    <td className="py-2.5 px-3 whitespace-nowrap">
                      <span className="font-semibold text-slate-100">{asset.symbol}</span>
                      <span className="text-slate-400 ml-1.5">{asset.name}</span>
                    </td>
                    <td className="py-2.5 px-3 tabular text-right text-slate-200">{formatPrice(asset.currentPrice)}</td>
                    <td
                      className={`py-2.5 px-3 tabular text-right ${
                        (asset.priceChange24hPct ?? 0) >= 0 ? 'text-emerald-400' : 'text-rose-400'
                      }`}
                    >
                      {formatPct(asset.priceChange24hPct)}
                    </td>
                    <td className="py-2.5 px-3 tabular text-right text-slate-200">{formatUsdCompact(asset.marketCap)}</td>
                    <td className="py-2.5 px-3 tabular text-right text-slate-300">{formatUsdCompact(asset.volume24h)}</td>
                    <td className="py-2.5 px-3 text-slate-300">{asset.category}</td>
                    <td className="py-2.5 px-3">
                      {asset.excluded ? (
                        <div className="space-y-1">
                          <StatusBadge label="EXCLUDED" tone="fail" />
                          <div className="text-[11px] text-rose-300/90">{asset.exclusionReasons.join('; ')}</div>
                        </div>
                      ) : (
                        <StatusBadge label="PASS" tone="pass" />
                      )}
                    </td>
                    <td className="py-2.5 px-3 text-right">
                      <button
                        type="button"
                        onClick={() => onSelectAssetForCompare(asset.symbol)}
                        className="px-2.5 py-1 text-[11px] bg-[#132038] hover:bg-[#1C2E52] border border-[#243656] text-teal-300 rounded cursor-pointer whitespace-nowrap"
                      >
                        Compare Exchanges
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {totalPages > 1 && (
          <div className="px-4 py-3 border-t border-[#1A2844] flex items-center justify-between text-xs text-slate-400">
            <span className="tabular">
              Page {currentPage} of {totalPages}
            </span>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={currentPage <= 1}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="px-3 py-1 bg-[#132038] border border-[#243656] rounded disabled:opacity-40 text-slate-200 cursor-pointer"
              >
                Previous
              </button>
              <button
                type="button"
                disabled={currentPage >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                className="px-3 py-1 bg-[#132038] border border-[#243656] rounded disabled:opacity-40 text-slate-200 cursor-pointer"
              >
                Next
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

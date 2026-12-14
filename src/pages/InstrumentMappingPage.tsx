import React, { useMemo, useState } from 'react';
import { RefreshCw, Search } from 'lucide-react';
import { StatusBadge } from '../components/StatusBadge.tsx';
import {
  SUPPORTED_EXCHANGES,
  type CanonicalInstrumentMap,
  type ExchangeId,
  type MappingOutcome,
  type UserSettings,
} from '../types/market.ts';
import { formatTimestamp } from '../utils/format.ts';

interface InstrumentMappingPageProps {
  mappings: CanonicalInstrumentMap[] | null;
  fetchedAt: string | null;
  errors: Partial<Record<ExchangeId, string>>;
  loading: boolean;
  settings: UserSettings;
  onFetch: (minExchanges: number, forceRefresh: boolean) => void;
  onCompareAsset: (canonicalAssetId: string) => void;
  onAnalyze: (exchange: ExchangeId, symbol: string) => void;
}

export const InstrumentMappingPage: React.FC<InstrumentMappingPageProps> = ({
  mappings,
  fetchedAt,
  errors,
  loading,
  settings,
  onFetch,
  onCompareAsset,
  onAnalyze,
}) => {
  const [minExchanges, setMinExchanges] = useState(1);
  const [outcomeFilter, setOutcomeFilter] = useState<'ALL' | MappingOutcome>('ALL');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const pageSize = 30;

  const filtered = useMemo(() => {
    const q = search.trim().toUpperCase();
    return (mappings ?? []).filter((m) => {
      if (outcomeFilter !== 'ALL' && m.outcome !== outcomeFilter) return false;
      if (q && !m.canonicalAssetId.includes(q)) return false;
      return true;
    });
  }, [mappings, outcomeFilter, search]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const currentPage = Math.min(page, totalPages);
  const rows = filtered.slice((currentPage - 1) * pageSize, currentPage * pageSize);

  const summary = useMemo(() => {
    const list = mappings ?? [];
    return {
      total: list.length,
      matched: list.filter((m) => m.outcome === 'MATCHED').length,
      ambiguous: list.filter((m) => m.outcome === 'AMBIGUOUS').length,
      unmatched: list.filter((m) => m.outcome === 'UNMATCHED').length,
      allFour: list.filter((m) => m.outcome === 'MATCHED' && m.verifiedExchangeCount === 4).length,
    };
  }, [mappings]);

  return (
    <div className="space-y-5">
      <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 flex flex-col md:flex-row md:items-center md:justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold text-slate-100">Canonical Instrument Mapping</h1>
          <p className="text-xs text-slate-400 mt-0.5">
            Maps verified perpetual contracts across Binance, Bybit, Bitget, and OKX to unambiguous canonical asset identities. Scaled symbols (e.g., 1000PEPE) or duplicate listings are flagged AMBIGUOUS.
          </p>
          {fetchedAt && (
            <div className="text-[11px] text-slate-500 mt-1 tabular">
              Updated: {formatTimestamp(fetchedAt, settings.timezone)}
            </div>
          )}
        </div>
        <div className="flex items-center gap-2">
          <select
            value={minExchanges}
            onChange={(e) => {
              const v = Number(e.target.value);
              setMinExchanges(v);
              onFetch(v, false);
            }}
            className="px-2.5 py-2 text-xs bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
          >
            <option value={1}>Min 1 Exchange</option>
            <option value={2}>Min 2 Exchanges</option>
            <option value={3}>Min 3 Exchanges</option>
            <option value={4}>Min 4 of 4 Exchanges</option>
          </select>
          <button
            type="button"
            onClick={() => onFetch(minExchanges, true)}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold bg-teal-600 hover:bg-teal-500 disabled:opacity-50 text-slate-950 rounded cursor-pointer whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Rebuild Mapping
          </button>
        </div>
      </div>

      {Object.keys(errors).length > 0 && (
        <div className="bg-amber-950/30 border border-amber-500/35 text-amber-200 rounded p-3 text-xs space-y-1">
          <div className="font-semibold">Partial Exchange Provider Warnings</div>
          {Object.entries(errors).map(([ex, err]) => (
            <div key={ex}>
              {ex.toUpperCase()}: {err}
            </div>
          ))}
        </div>
      )}

      {/* Summary metrics */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
        <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3.5">
          <div className="text-xs text-slate-400">Canonical Assets</div>
          <div className="mt-1 text-xl font-semibold tabular text-slate-100">{summary.total}</div>
        </div>
        <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3.5">
          <div className="text-xs text-slate-400">MATCHED</div>
          <div className="mt-1 text-xl font-semibold tabular text-emerald-400">{summary.matched}</div>
        </div>
        <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3.5">
          <div className="text-xs text-slate-400">AMBIGUOUS</div>
          <div className="mt-1 text-xl font-semibold tabular text-amber-400">{summary.ambiguous}</div>
        </div>
        <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3.5">
          <div className="text-xs text-slate-400">UNMATCHED</div>
          <div className="mt-1 text-xl font-semibold tabular text-rose-400">{summary.unmatched}</div>
        </div>
        <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3.5">
          <div className="text-xs text-slate-400">Verified on All 4</div>
          <div className="mt-1 text-xl font-semibold tabular text-teal-400">{summary.allFour}</div>
        </div>
      </div>

      {/* Filters */}
      <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3.5 flex flex-wrap items-center gap-3 text-xs">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-2.5" />
          <input
            type="text"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(1);
            }}
            placeholder="Filter canonical asset ID (e.g., BTC, ETH, SOL, ARB)..."
            className="w-full pl-8 pr-3 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 focus:outline-none focus:border-teal-500"
          />
        </div>
        <div className="inline-flex bg-[#080E1A] border border-[#1E2E4A] rounded p-0.5">
          {(['ALL', 'MATCHED', 'AMBIGUOUS', 'UNMATCHED'] as const).map((o) => (
            <button
              key={o}
              type="button"
              onClick={() => {
                setOutcomeFilter(o);
                setPage(1);
              }}
              className={`px-2.5 py-1 rounded text-xs cursor-pointer ${
                outcomeFilter === o ? 'bg-teal-600 text-slate-950 font-semibold' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {o}
            </button>
          ))}
        </div>
      </div>

      {/* Table */}
      <div className="bg-[#0C1425] border border-[#1E2E4A] rounded overflow-hidden">
        {loading && !mappings ? (
          <div className="p-8 text-center text-sm text-slate-400">Building canonical cross-exchange instrument mapping...</div>
        ) : !mappings || mappings.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-400">
            No mappings built yet. Click "Rebuild Mapping" to retrieve and verify active futures contracts.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-[#1A2844] text-slate-400 text-left bg-[#0A1120]">
                  <th className="py-2.5 px-3 font-medium">Canonical Asset</th>
                  <th className="py-2.5 px-3 font-medium">Outcome</th>
                  <th className="py-2.5 px-3 font-medium">Verified Count</th>
                  <th className="py-2.5 px-3 font-medium">Binance</th>
                  <th className="py-2.5 px-3 font-medium">Bybit</th>
                  <th className="py-2.5 px-3 font-medium">Bitget</th>
                  <th className="py-2.5 px-3 font-medium">OKX</th>
                  <th className="py-2.5 px-3 font-medium">Mapping Notes</th>
                  <th className="py-2.5 px-3 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#15223D]">
                {rows.map((m) => {
                  const firstEx = SUPPORTED_EXCHANGES.find((ex) => Boolean(m.exchanges[ex]));
                  return (
                    <tr key={m.canonicalAssetId} className="hover:bg-[#111C33]">
                      <td className="py-2.5 px-3 font-semibold text-slate-100">{m.canonicalAssetId}</td>
                      <td className="py-2.5 px-3">
                        <StatusBadge label={m.outcome} />
                      </td>
                      <td className="py-2.5 px-3 tabular text-slate-200">{m.verifiedExchangeCount} / 4</td>
                      {SUPPORTED_EXCHANGES.map((ex) => (
                        <td key={ex} className="py-2.5 px-3 tabular text-slate-300">
                          {m.exchanges[ex]?.exchangeSymbol ?? <span className="text-slate-600">—</span>}
                        </td>
                      ))}
                      <td className="py-2.5 px-3 text-[11px] text-slate-400 max-w-xs">
                        {m.reasons.length > 0 ? m.reasons.join('; ') : 'Unambiguous 1:1 perpetual mapping'}
                      </td>
                      <td className="py-2.5 px-3 text-right whitespace-nowrap space-x-1.5">
                        <button
                          type="button"
                          onClick={() => onCompareAsset(m.canonicalAssetId)}
                          className="px-2 py-1 text-[11px] bg-[#132038] hover:bg-[#1C2E52] border border-[#243656] text-slate-200 rounded cursor-pointer"
                        >
                          Compare
                        </button>
                        {firstEx && m.exchanges[firstEx] && (
                          <button
                            type="button"
                            onClick={() => onAnalyze(firstEx, m.exchanges[firstEx]!.exchangeSymbol)}
                            className="px-2 py-1 text-[11px] bg-teal-600/20 hover:bg-teal-600/30 border border-teal-500/40 text-teal-300 rounded cursor-pointer"
                          >
                            Analyze
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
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

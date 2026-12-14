import React, { useMemo, useState } from 'react';
import { RefreshCw, Search } from 'lucide-react';
import { StatusBadge } from '../components/StatusBadge.tsx';
import {
  EXCHANGE_LABELS,
  SUPPORTED_EXCHANGES,
  type ExchangeId,
  type NormalizedContract,
  type UserSettings,
} from '../types/market.ts';
import { formatTimestamp } from '../utils/format.ts';

interface FuturesUniversePageProps {
  contracts: NormalizedContract[] | null;
  errors: Partial<Record<ExchangeId, string>>;
  fetchedAt: string | null;
  loading: boolean;
  settings: UserSettings;
  onFetch: (forceRefresh: boolean) => void;
  onInspectMarketData: (exchange: ExchangeId, symbol: string) => void;
  onOpenAnalysis: (exchange: ExchangeId, symbol: string) => void;
}

export const FuturesUniversePage: React.FC<FuturesUniversePageProps> = ({
  contracts,
  errors,
  fetchedAt,
  loading,
  settings,
  onFetch,
  onInspectMarketData,
  onOpenAnalysis,
}) => {
  const [exchangeFilter, setExchangeFilter] = useState<'ALL' | ExchangeId>('ALL');
  const [verifiedFilter, setVerifiedFilter] = useState<'ALL' | 'VERIFIED' | 'UNVERIFIED'>('ALL');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const pageSize = 30;

  const filtered = useMemo(() => {
    const q = search.trim().toUpperCase();
    return (contracts ?? []).filter((c) => {
      if (exchangeFilter !== 'ALL' && c.exchange !== exchangeFilter) return false;
      if (verifiedFilter === 'VERIFIED' && !c.verified) return false;
      if (verifiedFilter === 'UNVERIFIED' && c.verified) return false;
      if (q && !c.exchangeSymbol.toUpperCase().includes(q) && !c.baseCurrency.toUpperCase().includes(q)) return false;
      return true;
    });
  }, [contracts, exchangeFilter, verifiedFilter, search]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const currentPage = Math.min(page, totalPages);
  const rows = filtered.slice((currentPage - 1) * pageSize, currentPage * pageSize);

  const exchangeCounts = useMemo(() => {
    const map: Record<ExchangeId, { total: number; verified: number }> = {
      binance: { total: 0, verified: 0 },
      bybit: { total: 0, verified: 0 },
      bitget: { total: 0, verified: 0 },
      okx: { total: 0, verified: 0 },
    };
    for (const c of contracts ?? []) {
      map[c.exchange].total += 1;
      if (c.verified) map[c.exchange].verified += 1;
    }
    return map;
  }, [contracts]);

  return (
    <div className="space-y-5">
      <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 flex flex-col md:flex-row md:items-center md:justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold text-slate-100">Futures Universe — Verified USDT Perpetual Contracts</h1>
          <p className="text-xs text-slate-400 mt-0.5">
            Direct contract specifications normalized from official exchange metadata. Unverified or non-normalized contract multipliers fail closed.
          </p>
          {fetchedAt && (
            <div className="text-[11px] text-slate-500 mt-1 tabular">
              Last Synced: {formatTimestamp(fetchedAt, settings.timezone)}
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
          {loading ? 'Syncing Contracts...' : 'Sync Exchange Contracts'}
        </button>
      </div>

      {/* Exchange Breakdown */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
        {SUPPORTED_EXCHANGES.map((ex) => {
          const stats = exchangeCounts[ex];
          const err = errors[ex];
          return (
            <div key={ex} className="bg-[#0C1425] border border-[#1E2E4A] rounded p-3.5">
              <div className="flex items-center justify-between gap-2">
                <div className="text-xs font-semibold text-slate-200">{EXCHANGE_LABELS[ex]}</div>
                <StatusBadge
                  label={err ? 'UNAVAILABLE' : stats.total > 0 ? 'OPERATIONAL' : 'NOT_CHECKED'}
                />
              </div>
              <div className="mt-2 text-xl font-semibold tabular text-slate-100">
                {stats.verified}{' '}
                <span className="text-xs font-normal text-slate-400">/ {stats.total} verified</span>
              </div>
              {err && <div className="mt-1.5 text-[11px] text-rose-400 break-words">{err}</div>}
            </div>
          );
        })}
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
            placeholder="Search exchange symbol or base asset (e.g. BTC, ETH, BTC-USDT-SWAP)..."
            className="w-full pl-8 pr-3 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 focus:outline-none focus:border-teal-500"
          />
        </div>
        <select
          value={exchangeFilter}
          onChange={(e) => {
            setExchangeFilter(e.target.value as 'ALL' | ExchangeId);
            setPage(1);
          }}
          className="px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
        >
          <option value="ALL">All Exchanges</option>
          {SUPPORTED_EXCHANGES.map((ex) => (
            <option key={ex} value={ex}>
              {ex.toUpperCase()}
            </option>
          ))}
        </select>
        <select
          value={verifiedFilter}
          onChange={(e) => {
            setVerifiedFilter(e.target.value as 'ALL' | 'VERIFIED' | 'UNVERIFIED');
            setPage(1);
          }}
          className="px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
        >
          <option value="ALL">All Verification States</option>
          <option value="VERIFIED">Verified Only</option>
          <option value="UNVERIFIED">Unverified Only</option>
        </select>
        <span className="text-slate-400 tabular ml-auto">{filtered.length} contracts</span>
      </div>

      {/* Contracts Table */}
      <div className="bg-[#0C1425] border border-[#1E2E4A] rounded overflow-hidden">
        {loading && !contracts ? (
          <div className="p-8 text-center text-sm text-slate-400">Querying official futures contract specifications...</div>
        ) : !contracts || contracts.length === 0 ? (
          <div className="p-8 text-center text-sm text-slate-400">
            No contracts loaded yet. Click "Sync Exchange Contracts" to query Binance, Bybit, Bitget, and OKX.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-[#1A2844] text-slate-400 text-left bg-[#0A1120]">
                  <th className="py-2.5 px-3 font-medium">Exchange</th>
                  <th className="py-2.5 px-3 font-medium">Symbol</th>
                  <th className="py-2.5 px-3 font-medium">Base / Settle</th>
                  <th className="py-2.5 px-3 font-medium">Qty Unit</th>
                  <th className="py-2.5 px-3 font-medium text-right">Multiplier</th>
                  <th className="py-2.5 px-3 font-medium text-right">Tick Size</th>
                  <th className="py-2.5 px-3 font-medium text-right">Qty Step</th>
                  <th className="py-2.5 px-3 font-medium text-right">Min Qty</th>
                  <th className="py-2.5 px-3 font-medium">Verification</th>
                  <th className="py-2.5 px-3 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#15223D]">
                {rows.map((c) => (
                  <tr key={`${c.exchange}:${c.exchangeSymbol}`} className="hover:bg-[#111C33]">
                    <td className="py-2.5 px-3 font-medium uppercase text-slate-300">{c.exchange}</td>
                    <td className="py-2.5 px-3 font-semibold text-slate-100 tabular">{c.exchangeSymbol}</td>
                    <td className="py-2.5 px-3 text-slate-300">
                      {c.baseCurrency} / {c.settlementCurrency}
                    </td>
                    <td className="py-2.5 px-3 tabular text-slate-300">{c.quantityUnit}</td>
                    <td className="py-2.5 px-3 tabular text-right text-slate-200">
                      {c.contractMultiplier !== null ? c.contractMultiplier : 'Unverified'}
                    </td>
                    <td className="py-2.5 px-3 tabular text-right text-slate-300">{c.tickSize ?? 'N/A'}</td>
                    <td className="py-2.5 px-3 tabular text-right text-slate-300">{c.quantityStep ?? 'N/A'}</td>
                    <td className="py-2.5 px-3 tabular text-right text-slate-300">{c.minOrderQty ?? 'N/A'}</td>
                    <td className="py-2.5 px-3">
                      <StatusBadge label={c.verified ? 'VERIFIED' : 'UNVERIFIED'} />
                      {c.verificationIssues.length > 0 && (
                        <div className="text-[11px] text-rose-400 mt-0.5 max-w-xs">{c.verificationIssues.join('; ')}</div>
                      )}
                    </td>
                    <td className="py-2.5 px-3 text-right whitespace-nowrap space-x-1.5">
                      <button
                        type="button"
                        onClick={() => onInspectMarketData(c.exchange, c.exchangeSymbol)}
                        className="px-2 py-1 text-[11px] bg-[#132038] hover:bg-[#1C2E52] border border-[#243656] text-slate-200 rounded cursor-pointer"
                      >
                        Data
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpenAnalysis(c.exchange, c.exchangeSymbol)}
                        className="px-2 py-1 text-[11px] bg-teal-600/20 hover:bg-teal-600/30 border border-teal-500/40 text-teal-300 rounded cursor-pointer"
                      >
                        Analyze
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

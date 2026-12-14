import React, { useMemo, useState } from 'react';
import { Download, Search } from 'lucide-react';
import { StatusBadge } from '../components/StatusBadge.tsx';
import type { ExchangeId, ResearchJournalEntry, UserSettings } from '../types/market.ts';
import { formatNumber, formatPrice, formatTimestamp } from '../utils/format.ts';

interface JournalPageProps {
  entries: ResearchJournalEntry[];
  settings: UserSettings;
  onUpdateEntry: (id: string, patch: Partial<Pick<ResearchJournalEntry, 'notes' | 'reviewStatus' | 'reviewNotes'>>) => void;
  onOpenAnalysis: (exchange: ExchangeId, symbol: string) => void;
}

export const JournalPage: React.FC<JournalPageProps> = ({ entries, settings, onUpdateEntry, onOpenAnalysis }) => {
  const [search, setSearch] = useState('');
  const [reviewFilter, setReviewFilter] = useState<'ALL' | ResearchJournalEntry['reviewStatus']>('ALL');
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const q = search.trim().toUpperCase();
    return entries.filter((e) => {
      if (reviewFilter !== 'ALL' && e.reviewStatus !== reviewFilter) return false;
      if (q && !e.exchangeSymbol.includes(q) && !e.canonicalAssetId.includes(q) && !e.notes.toUpperCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [entries, search, reviewFilter]);

  const selected = filtered.find((e) => e.id === selectedId) ?? filtered[0] ?? null;

  const exportJson = () => {
    const blob = new Blob([JSON.stringify(entries, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ctaquant-research-journal-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-5">
      <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-lg font-semibold text-slate-100">Research Journal</h1>
          <p className="text-xs text-slate-400 mt-0.5">
            Immutable research snapshots captured from Analysis Lab. Records are stored in browser-local storage and are never silently deleted. Export JSON for archival backup.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <span className="text-[11px] text-amber-300 font-mono">Storage: Browser-Local</span>
          <button
            type="button"
            disabled={entries.length === 0}
            onClick={exportJson}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs bg-[#132038] hover:bg-[#1C2E52] disabled:opacity-40 border border-[#243656] text-slate-200 rounded cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" /> Export JSON
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3 text-xs">
        <div className="relative flex-1 min-w-[200px]">
          <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-2.5" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search symbol or notes..."
            className="w-full pl-8 pr-3 py-1.5 bg-[#0C1425] border border-[#1E2E4A] rounded text-slate-100"
          />
        </div>
        <select
          value={reviewFilter}
          onChange={(e) => setReviewFilter(e.target.value as 'ALL' | ResearchJournalEntry['reviewStatus'])}
          className="px-2.5 py-1.5 bg-[#0C1425] border border-[#1E2E4A] rounded text-slate-100"
        >
          <option value="ALL">All Review States</option>
          <option value="UNREVIEWED">Unreviewed</option>
          <option value="CONFIRMED_HYPOTHESIS">Confirmed Hypothesis</option>
          <option value="INVALIDATED">Invalidated</option>
          <option value="ARCHIVED">Archived</option>
        </select>
      </div>

      {entries.length === 0 ? (
        <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-8 text-center text-sm text-slate-400">
          No research journal entries saved yet. Run an analysis in Analysis Lab and click "Save to Journal" to record an auditable snapshot.
        </div>
      ) : (
        <div className="grid grid-cols-1 xl:grid-cols-3 gap-5">
          <div className="xl:col-span-2 bg-[#0C1425] border border-[#1E2E4A] rounded overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-[#1A2844] text-slate-400 text-left bg-[#0A1120]">
                    <th className="py-2.5 px-3 font-medium">Instrument</th>
                    <th className="py-2.5 px-3 font-medium">Side</th>
                    <th className="py-2.5 px-3 font-medium text-right">Price</th>
                    <th className="py-2.5 px-3 font-medium">MTF</th>
                    <th className="py-2.5 px-3 font-medium">Verifier</th>
                    <th className="py-2.5 px-3 font-medium">Review</th>
                    <th className="py-2.5 px-3 font-medium text-right">Timestamp</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#15223D]">
                  {filtered.map((entry) => (
                    <tr
                      key={entry.id}
                      onClick={() => setSelectedId(entry.id)}
                      className={`cursor-pointer transition-colors ${
                        selected?.id === entry.id ? 'bg-teal-500/10' : 'hover:bg-[#111C33]'
                      }`}
                    >
                      <td className="py-2.5 px-3 whitespace-nowrap">
                        <span className="font-semibold text-slate-100">{entry.exchangeSymbol}</span>
                        <span className="text-slate-500 ml-1">
                          · {entry.exchange.toUpperCase()} · {entry.timeframe}
                        </span>
                      </td>
                      <td className="py-2.5 px-3"><StatusBadge label={entry.candidateSide} /></td>
                      <td className="py-2.5 px-3 tabular text-right text-slate-200">
                        {formatPrice(entry.marketPriceAtAnalysis)}
                      </td>
                      <td className="py-2.5 px-3"><StatusBadge label={entry.mtfResult} /></td>
                      <td className="py-2.5 px-3"><StatusBadge label={entry.verifierResult} /></td>
                      <td className="py-2.5 px-3 text-slate-300">{entry.reviewStatus.replace('_', ' ')}</td>
                      <td className="py-2.5 px-3 tabular text-right text-slate-400 whitespace-nowrap">
                        {formatTimestamp(entry.analysisTimestamp, settings.timezone)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {selected && (
            <div className="bg-[#0C1425] border border-[#1E2E4A] rounded p-4 space-y-3 text-xs">
              <div className="flex items-center justify-between border-b border-[#1A2844] pb-2">
                <div>
                  <div className="font-semibold text-sm text-slate-100">
                    {selected.exchangeSymbol} · {selected.exchange.toUpperCase()}
                  </div>
                  <div className="text-[11px] text-slate-500 tabular">{selected.verificationId}</div>
                </div>
                <StatusBadge label={selected.verifierResult} />
              </div>

              <div className="grid grid-cols-2 gap-2 tabular">
                <div><span className="text-slate-400">Entry Ref:</span> {formatPrice(selected.entryReference)}</div>
                <div><span className="text-slate-400">Stop Ref:</span> {formatPrice(selected.stopReference)}</div>
                <div><span className="text-slate-400">Target Ref:</span> {formatPrice(selected.targetReference)}</div>
                <div><span className="text-slate-400">RR:</span> {selected.riskRewardRatio ? `1:${formatNumber(selected.riskRewardRatio, 2)}` : 'N/A'}</div>
                <div><span className="text-slate-400">Liquidity:</span> {selected.liquidityResult}</div>
                <div><span className="text-slate-400">Funding:</span> {selected.fundingResult}</div>
              </div>

              {selected.blockingReasons.length > 0 && (
                <div className="p-2 bg-[#080E1A] border border-[#1E2E4A] rounded text-[11px] text-rose-300 space-y-0.5 max-h-28 overflow-y-auto">
                  {selected.blockingReasons.map((r, i) => <div key={i}>• {r}</div>)}
                </div>
              )}

              <div>
                <label className="block text-slate-400 mb-1">Research Notes</label>
                <textarea
                  rows={3}
                  value={selected.notes}
                  onChange={(e) => onUpdateEntry(selected.id, { notes: e.target.value })}
                  placeholder="Document structural observations and catalyst context..."
                  className="w-full p-2 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 focus:outline-none focus:border-teal-500"
                />
              </div>

              <div>
                <label className="block text-slate-400 mb-1">Post-Analysis Review Outcome</label>
                <select
                  value={selected.reviewStatus}
                  onChange={(e) =>
                    onUpdateEntry(selected.id, {
                      reviewStatus: e.target.value as ResearchJournalEntry['reviewStatus'],
                    })
                  }
                  className="w-full px-2.5 py-1.5 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100"
                >
                  <option value="UNREVIEWED">Unreviewed</option>
                  <option value="CONFIRMED_HYPOTHESIS">Confirmed Hypothesis</option>
                  <option value="INVALIDATED">Invalidated</option>
                  <option value="ARCHIVED">Archived</option>
                </select>
              </div>

              <div>
                <label className="block text-slate-400 mb-1">Later Review Notes</label>
                <textarea
                  rows={2}
                  value={selected.reviewNotes}
                  onChange={(e) => onUpdateEntry(selected.id, { reviewNotes: e.target.value })}
                  placeholder="Record what actually occurred after the snapshot..."
                  className="w-full p-2 bg-[#080E1A] border border-[#1E2E4A] rounded text-slate-100 focus:outline-none focus:border-teal-500"
                />
              </div>

              <div className="pt-2 border-t border-[#1A2844] flex items-center justify-between gap-2">
                <span className="text-[10px] text-slate-500 tabular">
                  {selected.reviewedAt
                    ? `Reviewed ${formatTimestamp(selected.reviewedAt, settings.timezone)}`
                    : 'Not yet reviewed'}
                </span>
                <button
                  type="button"
                  onClick={() => onOpenAnalysis(selected.exchange, selected.exchangeSymbol)}
                  className="px-2.5 py-1 text-[11px] bg-teal-600/20 hover:bg-teal-600/30 border border-teal-500/40 text-teal-300 rounded cursor-pointer"
                >
                  Open in Lab
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

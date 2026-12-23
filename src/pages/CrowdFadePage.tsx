import React, { useCallback, useEffect, useState } from 'react';
import { StatusBadge } from '../components/StatusBadge.tsx';
import { ActionButton, EmptyState, ErrorBanner, MetricTile, SkeletonRows, TerminalCard } from '../components/ui.tsx';
import type { CrowdFadeReport, CrowdFadeTrade } from '../types/crowdFade.ts';
import type { UserSettings } from '../types/market.ts';
import { api } from '../utils/api.ts';
import { formatPrice, formatTimestamp } from '../utils/format.ts';

const REFRESH_MS = 60_000;
const EXIT_LABEL = { TARGET: 'Target hit', STOP: 'Stop hit', TIME: '10 days over' } as const;

function fmtR(r: number | null): string {
  return r === null ? '–' : `${r >= 0 ? '+' : ''}${r.toFixed(2)}R`;
}

function openR(t: CrowdFadeTrade): number {
  const side = t.direction === 'LONG' ? 1 : -1;
  return (side * (t.lastPrice - t.entryPrice)) / (t.entryPrice * t.riskFraction);
}

export const CrowdFadePage: React.FC<{ settings: UserSettings }> = ({ settings }) => {
  const [report, setReport] = useState<CrowdFadeReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setReport(await api.getCrowdFade(settings.apiBaseUrl));
      setError(null);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Could not load the paper test');
    }
  }, [settings.apiBaseUrl]);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  const failing = report?.assets.filter((a) => a.error) ?? [];
  const s = report?.stats;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="max-w-3xl space-y-1">
          <h1 className="text-lg font-semibold text-slate-100">Crowd Fade (Paper)</h1>
          <p className="text-xs text-slate-400 leading-relaxed">
            When unusually many Binance accounts are on one side, this takes the other side with a 1:3 target. Trades
            are simulated. No order is ever placed. Judge it after {s?.reviewAfterTrades ?? 100} closed trades.
          </p>
        </div>
        <ActionButton variant="secondary" onClick={() => void load()}>
          Refresh
        </ActionButton>
      </div>

      {error && <ErrorBanner title="Paper test unavailable" message={error} onRetry={() => void load()} />}
      {report && !report.enabled && (
        <ErrorBanner title="Paper test is off" message="Remove DISABLE_CROWD_FADE_PAPER on the server and restart it." />
      )}
      {failing.length > 0 && (
        <ErrorBanner
          title={`Binance data is failing for ${failing.map((a) => a.asset).join(', ')}`}
          message={failing[0].error ?? ''}
        />
      )}

      {!report && !error && <SkeletonRows />}

      {report && s && (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <MetricTile
              label="Closed trades"
              value={`${s.closed} / ${s.reviewAfterTrades}`}
              detail={`${s.open} open now`}
            />
            <MetricTile
              label="Average result per trade"
              value={fmtR(s.averageNetR)}
              detail="Backtest: +0.16R"
              tone={s.averageNetR === null ? 'default' : s.averageNetR >= 0 ? 'positive' : 'negative'}
            />
            <MetricTile
              label="Trades in profit"
              value={s.winRatePct === null ? '–' : `${s.winRatePct.toFixed(0)}%`}
              detail="Backtest: 40%"
            />
            <MetricTile
              label="Worst drop"
              value={s.closed === 0 ? '–' : `${s.maxDrawdownR.toFixed(1)}R`}
              detail="Backtest: 40R"
            />
          </div>

          <TerminalCard
            title="Trades"
            subtitle={
              report.telegramReady
                ? 'Alerts go to Telegram. Results include fees, slippage and funding.'
                : 'Telegram alerts are off. Results include fees, slippage and funding.'
            }
            noPadding
          >
            {report.trades.length === 0 ? (
              <EmptyState
                title="No paper trades yet"
                description="A trade opens when a coin's long/short ratio becomes extreme. Expect roughly 30 a month across the 10 coins."
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs tabular">
                  <thead>
                    <tr className="border-b border-[#1A2844] text-slate-400 text-left bg-[#0A1120] whitespace-nowrap">
                      <th className="py-2.5 px-4 font-medium">Opened</th>
                      <th className="py-2.5 px-3 font-medium">Coin</th>
                      <th className="py-2.5 px-3 font-medium text-right">Entry</th>
                      <th className="py-2.5 px-3 font-medium text-right">Stop</th>
                      <th className="py-2.5 px-3 font-medium text-right">Target</th>
                      <th className="py-2.5 px-3 font-medium">Status</th>
                      <th className="py-2.5 px-4 font-medium text-right">Result</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#15223D] whitespace-nowrap">
                    {report.trades.map((t) => {
                      const r = t.status === 'OPEN' ? openR(t) : (t.netR ?? 0);
                      return (
                        <tr key={t.id} className="hover:bg-[#111C33]">
                          <td className="py-2.5 px-4 text-slate-400">
                            {formatTimestamp(t.openedAtMs, settings.timezone)}
                          </td>
                          <td className="py-2.5 px-3 text-slate-200">
                            <span className="font-medium mr-2">{t.asset}</span>
                            <StatusBadge label={t.direction} />
                          </td>
                          <td className="py-2.5 px-3 text-right">{formatPrice(t.entryPrice)}</td>
                          <td className="py-2.5 px-3 text-right">{formatPrice(t.stopPrice)}</td>
                          <td className="py-2.5 px-3 text-right">{formatPrice(t.targetPrice)}</td>
                          <td className="py-2.5 px-3 text-slate-300">
                            {t.exitReason ? EXIT_LABEL[t.exitReason] : 'Open'}
                          </td>
                          <td
                            className={`py-2.5 px-4 text-right font-medium ${r >= 0 ? 'text-emerald-400' : 'text-rose-400'}`}
                          >
                            {fmtR(r)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </TerminalCard>

          <TerminalCard
            title="Crowd position now"
            subtitle="A trade opens when the score first passes +1.5 (SHORT) or −1.5 (LONG)."
            noPadding
          >
            <div className="overflow-x-auto">
              <table className="w-full text-xs tabular">
                <thead>
                  <tr className="border-b border-[#1A2844] text-slate-400 text-left bg-[#0A1120] whitespace-nowrap">
                    <th className="py-2.5 px-4 font-medium">Coin</th>
                    <th className="py-2.5 px-3 font-medium text-right">Long/short ratio</th>
                    <th className="py-2.5 px-3 font-medium text-right">Score</th>
                    <th className="py-2.5 px-4 font-medium text-right">Reading</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#15223D] whitespace-nowrap">
                  {report.assets.map((a) => (
                    <tr key={a.asset} className="hover:bg-[#111C33]">
                      <td className="py-2.5 px-4 font-medium text-slate-200">{a.asset}</td>
                      <td className="py-2.5 px-3 text-right">{a.longShortRatio?.toFixed(2) ?? '–'}</td>
                      <td
                        className={`py-2.5 px-3 text-right ${Math.abs(a.zScore ?? 0) > 1.5 ? 'text-amber-300 font-medium' : ''}`}
                      >
                        {a.zScore?.toFixed(2) ?? '–'}
                      </td>
                      <td className="py-2.5 px-4 text-right text-slate-400">
                        {a.readingHourMs === null ? 'No data yet' : formatTimestamp(a.readingHourMs, settings.timezone)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </TerminalCard>
        </>
      )}
    </div>
  );
};

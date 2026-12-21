import React from 'react';
import { StatusBadge, type SemanticTone } from './StatusBadge.tsx';
import type {
  HierarchicalMarketRegimeResult,
  HierarchicalTimeframeRegimeNode,
  MarketRegimeType,
  RegimePolicyMode,
} from '../types/market.ts';
import { formatAgeMs, formatNumber, formatPct, formatPrice, formatTimestamp } from '../utils/format.ts';

interface HierarchicalRegimeMatrixProps {
  hierarchical: HierarchicalMarketRegimeResult;
  timezone?: string;
  title?: string;
  compact?: boolean;
}

const REGIME_SHORT: Record<MarketRegimeType, string> = {
  STRONG_BULLISH_TREND: 'STRONG BULLISH',
  STRONG_BEARISH_TREND: 'STRONG BEARISH',
  SIDEWAYS_RANGE: 'SIDEWAYS RANGE',
  HIGH_VOLATILITY: 'HIGH VOLATILITY',
  LOW_VOLATILITY: 'LOW VOLATILITY',
  TRANSITION_UNCERTAIN: 'TRANSITION',
};

function regimeTone(regime: MarketRegimeType): SemanticTone {
  if (regime === 'STRONG_BULLISH_TREND') return 'pass';
  if (regime === 'STRONG_BEARISH_TREND') return 'fail';
  if (regime === 'SIDEWAYS_RANGE' || regime === 'HIGH_VOLATILITY' || regime === 'TRANSITION_UNCERTAIN') {
    return 'warn';
  }
  return 'neutral';
}

function decisionTone(decision: HierarchicalMarketRegimeResult['decision']): SemanticTone {
  if (decision === 'ALLOW_LONG' || decision === 'ALLOW_SHORT') return 'pass';
  return 'fail';
}

function alignmentTone(alignment: HierarchicalMarketRegimeResult['htfAlignment']): SemanticTone {
  if (alignment === 'ALIGNED_BULLISH' || alignment === 'ALIGNED_BEARISH') return 'pass';
  if (alignment === 'NEUTRAL_4H') return 'warn';
  return 'fail';
}

function policyTone(policy: RegimePolicyMode): SemanticTone {
  if (policy === 'STRICT') return 'warn';
  if (policy === 'BALANCED') return 'pass';
  return 'neutral';
}

function roleLabel(role: HierarchicalTimeframeRegimeNode['role']): string {
  switch (role) {
    case 'PRIMARY_TREND':
      return '1H · Primary Trend';
    case 'CONFIRMATION':
      return '15M · Trend Confirmation';
    case 'OPTIONAL_CONTEXT':
      return '4H · Optional Context';
    case 'PRIMARY_EXECUTION':
      return '15M · Confirmation';
    case 'MACRO_ANCHOR':
      return '4H · Context (Legacy)';
  }
}

export const HierarchicalRegimeMatrix: React.FC<HierarchicalRegimeMatrixProps> = ({
  hierarchical,
  timezone = 'Asia/Kolkata',
  title = '1H Primary / 15M Confirmation Trend Matrix (4H Optional Context)',
  compact = false,
}) => {
  const nodes: HierarchicalTimeframeRegimeNode[] = [
    hierarchical.tf1h,
    hierarchical.tf15m,
    hierarchical.tf4h,
  ];
  const ta = hierarchical.trendArchitecture;

  return (
    <section className="bg-[#0C1425] border border-[#1E2E4A] rounded overflow-hidden text-xs">
      {/* Header */}
      <div className="px-4 py-3 border-b border-[#1A2844] flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold text-slate-100">{title}</h2>
            <StatusBadge
              label={`POLICY: ${hierarchical.policyMode}${hierarchical.policyMode === 'BALANCED' ? ' (DEFAULT)' : ''}`}
              tone={policyTone(hierarchical.policyMode)}
            />
          </div>
          <div className="text-[11px] text-slate-400">
            Deterministic classification (ADX, +DI/-DI, EMA 20/50/200 alignment &amp; slopes, ATR%, BB Width%, Efficiency Ratio, Market Structure, Data Freshness)
            {' · '}
            <span className="tabular text-slate-500">
              {formatTimestamp(hierarchical.evaluatedAt, timezone)}
            </span>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge label={`HTF: ${hierarchical.htfAlignment}`} tone={alignmentTone(hierarchical.htfAlignment)} />
          <StatusBadge label={hierarchical.decision} tone={decisionTone(hierarchical.decision)} />
          <StatusBadge label={`DATA: ${hierarchical.dataStatus}`} tone={hierarchical.dataStatus === 'PASS' ? 'pass' : 'fail'} />
        </div>
      </div>

      {/* Concise 1H / 15M / 4H / Final Trend Summary Strip */}
      {ta && (
        <div className="px-4 py-2.5 bg-[#080E1A] border-b border-[#1A2844] grid grid-cols-2 md:grid-cols-4 gap-3 text-[11px]">
          <div>
            <div className="text-slate-400">1H Trend (Primary)</div>
            <div className="mt-1 font-mono font-semibold text-slate-100">{ta.primaryTrendDirection}</div>
          </div>
          <div>
            <div className="text-slate-400">15M Confirmation</div>
            <div className="mt-1 font-mono font-semibold text-slate-100">{ta.confirmationDirection}</div>
          </div>
          <div>
            <div className="text-slate-400">4H Context (Optional)</div>
            <div className="mt-1 flex items-center gap-1.5">
              <StatusBadge
                label={ta.optionalContextStatus}
                tone={
                  ta.optionalContextStatus === 'SUPPORTIVE'
                    ? 'pass'
                    : ta.optionalContextStatus === 'OPPOSING'
                      ? 'warn'
                      : 'neutral'
                }
              />
              <span className="font-mono text-slate-400 text-[10px]">
                {ta.optionalHigherTimeframeDirection}
              </span>
            </div>
          </div>
          <div>
            <div className="text-slate-400">Final Trend</div>
            <div className="mt-1">
              <StatusBadge
                label={ta.finalTrendDecision}
                tone={
                  ta.finalTrendDecision === 'LONG_CANDIDATE' || ta.finalTrendDecision === 'SHORT_CANDIDATE'
                    ? 'pass'
                    : ta.finalTrendDecision === 'NO_TRADE'
                      ? 'neutral'
                      : 'warn'
                }
              />
            </div>
          </div>
        </div>
      )}

      {/* Legacy Strict Confirmation Banner (only rendered if legacy mode explicitly requires it) */}
      {hierarchical.strictConfirmationRequired && (
        <div className="px-4 py-2 bg-amber-950/35 border-b border-amber-500/30 text-[11px] text-amber-200 flex flex-wrap items-center justify-between gap-2">
          <span className="font-medium">
            Strict Confirmation Required ({hierarchical.policyMode} legacy mode)
          </span>
        </div>
      )}

      {/* 15M / 1H / 4H Matrix Table */}
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead>
            <tr className="border-b border-[#1A2844] text-slate-400 text-left bg-[#080E1A]">
              <th className="py-2 px-3 font-medium whitespace-nowrap">Timeframe / Role</th>
              <th className="py-2 px-3 font-medium whitespace-nowrap">Regime</th>
              <th className="py-2 px-2.5 font-medium text-right whitespace-nowrap">Conf.</th>
              <th className="py-2 px-3 font-medium whitespace-nowrap">EMA 20 / 50 / 200</th>
              <th className="py-2 px-2.5 font-medium text-right whitespace-nowrap">EMA Slopes (20/50)</th>
              <th className="py-2 px-2.5 font-medium text-right whitespace-nowrap">ADX · +DI/-DI</th>
              <th className="py-2 px-2.5 font-medium text-right whitespace-nowrap">ATR% / BBW%</th>
              <th className="py-2 px-2.5 font-medium text-right whitespace-nowrap">Eff. Ratio</th>
              <th className="py-2 px-2.5 font-medium whitespace-nowrap">Structure</th>
              <th className="py-2 px-3 font-medium whitespace-nowrap">Freshness</th>
              <th className="py-2 px-3 font-medium text-right whitespace-nowrap">Policy Check</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#15223D]">
            {nodes.map((node) => {
              const a = node.assessment;
              const ev = a.supportingEvidence;
              const fresh = a.dataFreshness;
              return (
                <tr key={node.timeframe} className="hover:bg-[#111C33]">
                  <td className="py-2.5 px-3 whitespace-nowrap">
                    <div className="font-semibold text-slate-100">{roleLabel(node.role)}</div>
                    <div className="text-[11px] font-mono text-slate-500">
                      Allowed: {a.allowedDirections.length > 0 ? a.allowedDirections.join(', ') : 'NONE'}
                    </div>
                  </td>
                  <td className="py-2.5 px-3 whitespace-nowrap">
                    <StatusBadge label={REGIME_SHORT[a.regime]} tone={regimeTone(a.regime)} />
                    {!compact && (
                      <div className="text-[10px] text-slate-400 mt-1 max-w-[230px] whitespace-normal leading-snug">
                        {a.reason}
                      </div>
                    )}
                  </td>
                  <td className="py-2.5 px-2.5 text-right font-mono tabular text-slate-200 whitespace-nowrap">
                    {a.confidenceScore}/100
                  </td>
                  <td className="py-2.5 px-3 whitespace-nowrap">
                    <div className="flex items-center gap-1.5">
                      <StatusBadge label={ev.emaAlignment} />
                      {ev.ema200Relation && ev.ema200Relation !== 'UNAVAILABLE' && (
                        <span className="text-[10px] font-mono text-slate-400">
                          {ev.ema200Relation === 'ABOVE_EMA200'
                            ? '>200'
                            : ev.ema200Relation === 'BELOW_EMA200'
                              ? '<200'
                              : '=200'}
                        </span>
                      )}
                    </div>
                    {!compact && (
                      <div className="text-[10px] font-mono tabular text-slate-500 mt-0.5">
                        {ev.ema20 !== undefined && ev.ema20 !== null ? formatPrice(ev.ema20) : '—'} /{' '}
                        {ev.ema50 !== undefined && ev.ema50 !== null ? formatPrice(ev.ema50) : '—'} /{' '}
                        {ev.ema200 !== undefined && ev.ema200 !== null ? formatPrice(ev.ema200) : '—'}
                      </div>
                    )}
                  </td>
                  <td className="py-2.5 px-2.5 text-right font-mono tabular text-slate-300 whitespace-nowrap">
                    <div>{formatPct(ev.ema20SlopePct, 3)}</div>
                    <div className="text-[11px] text-slate-500">{formatPct(ev.ema50SlopePct, 3)}</div>
                  </td>
                  <td className="py-2.5 px-2.5 text-right font-mono tabular whitespace-nowrap">
                    <div className="text-slate-100">{formatNumber(ev.adx14, 1)}</div>
                    <div className="text-[11px] text-slate-400">
                      <span className="text-emerald-400">{formatNumber(ev.plusDi14, 1)}</span> /{' '}
                      <span className="text-rose-400">{formatNumber(ev.minusDi14, 1)}</span>
                    </div>
                  </td>
                  <td className="py-2.5 px-2.5 text-right font-mono tabular text-slate-300 whitespace-nowrap">
                    <div>{ev.atrRelativePct !== null ? `${ev.atrRelativePct.toFixed(2)}%` : 'N/A'}</div>
                    <div className="text-[11px] text-slate-500">
                      BBW {ev.bbWidthPct !== null ? `${ev.bbWidthPct.toFixed(2)}%` : 'N/A'}
                    </div>
                  </td>
                  <td className="py-2.5 px-2.5 text-right font-mono tabular text-slate-200 whitespace-nowrap">
                    {formatNumber(ev.efficiencyRatio, 2)}
                  </td>
                  <td className="py-2.5 px-2.5 whitespace-nowrap">
                    <StatusBadge label={ev.structureBias} />
                    <div className="text-[10px] font-mono tabular text-slate-500 mt-0.5">
                      {ev.recentSwingCount} pivots
                    </div>
                  </td>
                  <td className="py-2.5 px-3 whitespace-nowrap">
                    <StatusBadge label={fresh.status} />
                    <div className="text-[10px] font-mono tabular text-slate-500 mt-0.5">
                      {fresh.closedCandleCount} bars · {formatAgeMs(fresh.ageMs)}
                    </div>
                  </td>
                  <td className="py-2.5 px-3 text-right whitespace-nowrap">
                    {node.isOptionalContext ? (
                      <StatusBadge label="OPTIONAL" tone="neutral" />
                    ) : (
                      <StatusBadge
                        label={node.alignedWithDecision ? 'ALIGNED' : 'BLOCKING'}
                        tone={node.alignedWithDecision ? 'pass' : 'fail'}
                      />
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Decision Evidence & Blocking Reasons */}
      <div className="px-4 py-3 bg-[#080E1A] border-t border-[#1A2844] grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="space-y-1.5">
          <div className="text-[11px] font-semibold text-slate-300 uppercase tracking-wide">
            Decision Rationale &amp; Evidence
          </div>
          <p className="text-xs text-slate-200 leading-relaxed">{hierarchical.reason}</p>
          {hierarchical.evidenceSummary.length > 0 && (
            <ul className="space-y-0.5 text-[11px] text-slate-400 font-mono">
              {hierarchical.evidenceSummary.map((line, i) => (
                <li key={i}>• {line}</li>
              ))}
            </ul>
          )}
        </div>

        <div className="space-y-1.5">
          <div className="text-[11px] font-semibold text-slate-300 uppercase tracking-wide">
            Blocking Reasons ({hierarchical.blockingReasons.length})
          </div>
          {hierarchical.blockingReasons.length === 0 ? (
            <div className="text-xs text-emerald-300">
              No regime or higher-timeframe policy blocks active under {hierarchical.policyMode} mode.
            </div>
          ) : (
            <ul className="space-y-1 text-[11px] text-rose-300">
              {hierarchical.blockingReasons.map((reason, i) => (
                <li key={i} className="bg-rose-950/25 border border-rose-500/25 rounded px-2.5 py-1">
                  {reason}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
};

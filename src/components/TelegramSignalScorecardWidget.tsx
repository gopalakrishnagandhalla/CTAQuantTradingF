import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  Download,
  Play,
  RefreshCw,
  Search,
} from 'lucide-react';
import { useAppState } from '../context/AppContext.tsx';
import type {
  CandidateProfileTag,
  ExchangeId,
  PrimaryTimeframe,
  SignalLifecycleState,
  TelegramScorecardClosedEntry,
  TelegramScorecardEquityPoint,
  TelegramScorecardScope,
  TelegramSignalScorecardReport,
} from '../types/market.ts';
import { api } from '../utils/api.ts';
import { formatNumber, formatTimestamp } from '../utils/format.ts';
import { LiveSignalProximityBar } from './LiveSignalProximityBar.tsx';
import { SignalReplayDrawer } from './SignalReplayDrawer.tsx';

const ACTIVE_SIGNAL_STATES = new Set<SignalLifecycleState>([
  'PUBLISHED',
  'PENDING_ENTRY',
  'ACTIVE_MONITORING',
  'TARGET_1_OBSERVED',
  'TARGET_2_OBSERVED',
]);

export interface TelegramSignalScorecardWidgetProps {
  apiBaseUrl: string;
  compact?: boolean;
  refreshKey?: number;
  filters?: {
    profile?: CandidateProfileTag;
    direction?: 'LONG' | 'SHORT';
    timeframe?: PrimaryTimeframe;
    exchange?: ExchangeId;
  };
  onOpenScorecardPage?: () => void;
  onOpenSignalCenter?: () => void;
  onInspectSignal?: (signalId: string) => void;
}

type CurveUnit = 'R' | 'USDT' | 'PCT';
type OutcomeFilter = 'ALL' | TelegramScorecardClosedEntry['outcome'];

const RISK_UNIT_OPTIONS = [100, 250, 500, 1000] as const;

function fmtPct(v: number | null, signed = false): string {
  if (v === null || !Number.isFinite(v)) return 'N/A';
  const sign = signed && v > 0 ? '+' : '';
  return `${sign}${v.toFixed(1)}%`;
}

function fmtPct2(v: number | null, signed = false): string {
  if (v === null || !Number.isFinite(v)) return 'N/A';
  const sign = signed && v > 0 ? '+' : '';
  return `${sign}${v.toFixed(2)}%`;
}

function fmtR(v: number | null, signed = true): string {
  if (v === null || !Number.isFinite(v)) return 'N/A';
  const sign = signed && v > 0 ? '+' : '';
  return `${sign}${formatNumber(v, 2)}R`;
}

function fmtRatio(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return 'N/A';
  return `1 : ${formatNumber(v, 2)}`;
}

function fmtUsdt(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return 'N/A';
  const sign = v > 0 ? '+' : v < 0 ? '-' : '';
  return `${sign}$${Math.abs(v).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function outcomeMeta(outcome: TelegramScorecardClosedEntry['outcome']): {
  label: string;
  tone: string;
} {
  switch (outcome) {
    case 'TARGET_3':
      return { label: 'Full T3', tone: 'text-emerald-300' };
    case 'TARGET_2_PARTIAL_STOP':
      return { label: 'T2 Partial', tone: 'text-teal-300' };
    case 'TARGET_1_PARTIAL_STOP':
      return { label: 'T1 Partial', tone: 'text-sky-300' };
    case 'STOP_LOSS':
    default:
      return { label: 'Stop-Loss', tone: 'text-rose-300' };
  }
}

function computeDerivedCurveMetrics(points: TelegramScorecardEquityPoint[]): {
  maxDrawdownR: number | null;
  streakLabel: string;
  streakTone: string;
  avgWinR: number | null;
  avgLossR: number | null;
} {
  if (points.length === 0) {
    return {
      maxDrawdownR: null,
      streakLabel: 'N/A',
      streakTone: 'text-slate-400',
      avgWinR: null,
      avgLossR: null,
    };
  }

  let peak = 0;
  let maxDd = 0;
  const wins: number[] = [];
  const losses: number[] = [];

  for (const pt of points) {
    if (pt.cumulativeR > peak) peak = pt.cumulativeR;
    const dd = peak - pt.cumulativeR;
    if (dd > maxDd) maxDd = dd;

    if (pt.signalR > 0) wins.push(pt.signalR);
    else if (pt.signalR < 0) losses.push(pt.signalR);
  }

  // Current streak from newest closed signal backwards
  let streakCount = 0;
  let streakType: 'W' | 'L' | null = null;
  for (let i = points.length - 1; i >= 0; i -= 1) {
    const type: 'W' | 'L' = points[i].signalR >= 0 ? 'W' : 'L';
    if (streakType === null) {
      streakType = type;
      streakCount = 1;
    } else if (type === streakType) {
      streakCount += 1;
    } else {
      break;
    }
  }

  return {
    maxDrawdownR: Number(maxDd.toFixed(2)),
    streakLabel: streakType ? `${streakCount}${streakType}` : 'N/A',
    streakTone: streakType === 'W' ? 'text-emerald-300' : streakType === 'L' ? 'text-rose-300' : 'text-slate-400',
    avgWinR: wins.length > 0 ? Number((wins.reduce((a, b) => a + b, 0) / wins.length).toFixed(2)) : null,
    avgLossR: losses.length > 0 ? Number((losses.reduce((a, b) => a + b, 0) / losses.length).toFixed(2)) : null,
  };
}

function escapeCsvCell(val: string | number | boolean): string {
  const s = String(val);
  if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function downloadClosedSignalsCsv(entries: TelegramScorecardClosedEntry[], riskUnit: number): void {
  const headers = [
    'Signal ID',
    'Asset',
    'Direction',
    'Timeframe',
    'Exchange',
    'Symbol',
    'Outcome',
    'Highest Target',
    'Planned R:R',
    'Achieved Target R:R',
    'Realized R',
    '1x PnL %',
    `Benchmark PnL USDT (1R=$${riskUnit})`,
    'Stop Distance %',
    'Telegram Delivered',
    'Published At',
    'Closed At',
  ];

  const rows = entries.map((e) =>
    [
      e.signalId,
      e.canonicalAssetId,
      e.direction,
      e.timeframe,
      e.preferredExchange.toUpperCase(),
      e.preferredSymbol,
      e.outcome,
      e.highestTargetHit,
      e.plannedRR,
      e.achievedTargetRR,
      e.realizedR,
      e.realizedPnlPct,
      e.benchmarkPnlUsdt,
      e.stopDistancePct,
      e.telegramDelivered ? 'YES' : 'NO',
      e.publishedAt,
      e.closedAt,
    ]
      .map(escapeCsvCell)
      .join(',')
  );

  const csv = [headers.map(escapeCsvCell).join(','), ...rows].join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `ctaquant-telegram-scorecard-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

const InstitutionalEquityChart: React.FC<{
  points: TelegramScorecardEquityPoint[];
  unit: CurveUnit;
  compact?: boolean;
}> = ({ points, unit, compact = false }) => {
  const gradId = useId();
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  const width = compact ? 340 : 760;
  const height = compact ? 76 : 188;
  const padLeft = compact ? 6 : 58;
  const padRight = compact ? 8 : 16;
  const padTop = compact ? 8 : 14;
  const padBottom = compact ? 8 : 24;

  const getValue = useCallback(
    (p: TelegramScorecardEquityPoint) => {
      if (unit === 'USDT') return p.cumulativeBenchmarkUsdt;
      if (unit === 'PCT') return p.cumulativePnlPct;
      return p.cumulativeR;
    },
    [unit]
  );

  const formatAxis = useCallback(
    (v: number) => {
      if (unit === 'USDT') return fmtUsdt(v);
      if (unit === 'PCT') return fmtPct(v, true);
      return fmtR(v);
    },
    [unit]
  );

  const chart = useMemo(() => {
    const rawVals = [0, ...points.map(getValue)];
    const min = Math.min(...rawVals, 0);
    const max = Math.max(...rawVals, 0);
    const span = max - min || 1;
    const plotW = width - padLeft - padRight;
    const plotH = height - padTop - padBottom;

    const coords = rawVals.map((val, idx) => {
      const x =
        rawVals.length === 1 ? padLeft + plotW : padLeft + (idx / (rawVals.length - 1)) * plotW;
      const y = padTop + plotH - ((val - min) / span) * plotH;
      return { x, y, val, point: idx === 0 ? null : points[idx - 1] };
    });

    const zeroY = padTop + plotH - ((0 - min) / span) * plotH;
    const linePath = coords
      .map((c, i) => `${i === 0 ? 'M' : 'L'}${c.x.toFixed(1)},${c.y.toFixed(1)}`)
      .join(' ');
    const areaPath = `${linePath} L${coords[coords.length - 1].x.toFixed(1)},${zeroY.toFixed(
      1
    )} L${coords[0].x.toFixed(1)},${zeroY.toFixed(1)} Z`;

    const last = coords[coords.length - 1];
    const positive = last.val >= 0;
    const gridLevels = [max, (max + min) / 2, min].map((val) => ({
      val,
      y: padTop + plotH - ((val - min) / span) * plotH,
    }));

    return { coords, zeroY, linePath, areaPath, last, positive, min, max, gridLevels };
  }, [points, getValue, width, height, padLeft, padRight, padTop, padBottom]);

  const strokeColor = chart.positive ? '#34d399' : '#fb7185';
  const activeCoord =
    hoveredIdx !== null && chart.coords[hoveredIdx] ? chart.coords[hoveredIdx] : chart.last;

  return (
    <div className="space-y-2">
      {!compact && activeCoord.point && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
          <div className="flex flex-wrap items-center gap-2 font-mono tabular-nums">
            <span className="text-slate-100 font-semibold">{activeCoord.point.asset}</span>
            <span className="text-slate-600">·</span>
            <span className="text-slate-400">{activeCoord.point.signalId}</span>
            <span className="text-slate-600">·</span>
            <span>{formatTimestamp(activeCoord.point.closedAt)}</span>
          </div>
          <div className="flex items-center gap-3 font-mono tabular-nums">
            <span className={activeCoord.point.signalR >= 0 ? 'text-emerald-300' : 'text-rose-300'}>
              Signal {fmtR(activeCoord.point.signalR)}
            </span>
            <span className="text-slate-600">·</span>
            <span className={activeCoord.val >= 0 ? 'text-emerald-300 font-semibold' : 'text-rose-300 font-semibold'}>
              Cumulative {formatAxis(activeCoord.val)}
            </span>
          </div>
        </div>
      )}

      <svg
        viewBox={`0 0 ${width} ${height}`}
        className={`w-full ${compact ? 'h-[76px]' : 'h-[188px]'} overflow-visible select-none`}
        role="img"
        aria-label={`Cumulative performance curve across ${points.length} closed automated targets`}
        onMouseLeave={() => setHoveredIdx(null)}
      >
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={strokeColor} stopOpacity="0.24" />
            <stop offset="100%" stopColor={strokeColor} stopOpacity="0.01" />
          </linearGradient>
        </defs>

        {/* Horizontal Gridlines & Y-Axis Labels (full mode) */}
        {!compact &&
          chart.gridLevels.map((g, i) => (
            <g key={i}>
              <line
                x1={padLeft}
                x2={width - padRight}
                y1={g.y}
                y2={g.y}
                stroke="#18253E"
                strokeWidth="1"
              />
              <text
                x={padLeft - 8}
                y={g.y + 3.5}
                textAnchor="end"
                fill="#64748B"
                fontSize="10"
                fontFamily="JetBrains Mono, ui-monospace, monospace"
              >
                {formatAxis(g.val)}
              </text>
            </g>
          ))}

        {/* Dashed Zero Baseline */}
        <line
          x1={padLeft}
          x2={width - padRight}
          y1={chart.zeroY}
          y2={chart.zeroY}
          stroke="#2E456E"
          strokeDasharray="4 4"
          strokeWidth="1"
        />

        {/* Area & Line */}
        <path d={chart.areaPath} fill={`url(#${gradId})`} />
        <path
          d={chart.linePath}
          fill="none"
          stroke={strokeColor}
          strokeWidth={compact ? '1.75' : '2'}
          strokeLinejoin="round"
          strokeLinecap="round"
        />

        {/* Interactive Point Markers */}
        {!compact &&
          chart.coords.slice(1).map((c, idx) => {
            const realIdx = idx + 1;
            const isHovered = hoveredIdx === realIdx;
            return (
              <g key={c.point?.signalId ?? realIdx}>
                {isHovered && (
                  <line
                    x1={c.x}
                    x2={c.x}
                    y1={padTop}
                    y2={height - padBottom}
                    stroke="#385483"
                    strokeDasharray="2 2"
                    strokeWidth="1"
                  />
                )}
                <circle
                  cx={c.x}
                  cy={c.y}
                  r={isHovered ? 4.5 : 3}
                  fill={c.point && c.point.signalR >= 0 ? '#34d399' : '#fb7185'}
                  stroke="#0C1425"
                  strokeWidth="1.5"
                />
                <circle
                  cx={c.x}
                  cy={c.y}
                  r="12"
                  fill="transparent"
                  className="cursor-pointer"
                  onMouseEnter={() => setHoveredIdx(realIdx)}
                />
              </g>
            );
          })}

        {compact && (
          <circle
            cx={chart.last.x}
            cy={chart.last.y}
            r="3"
            fill={strokeColor}
            stroke="#0C1425"
            strokeWidth="1.5"
          />
        )}

        {/* X-Axis Endpoints (full mode) */}
        {!compact && points.length > 0 && (
          <>
            <text
              x={padLeft}
              y={height - 4}
              textAnchor="start"
              fill="#64748B"
              fontSize="10"
              fontFamily="JetBrains Mono, ui-monospace, monospace"
            >
              Baseline (0)
            </text>
            <text
              x={width - padRight}
              y={height - 4}
              textAnchor="end"
              fill="#64748B"
              fontSize="10"
              fontFamily="JetBrains Mono, ui-monospace, monospace"
            >
              Closed #{points.length} · {points[points.length - 1].asset}
            </text>
          </>
        )}
      </svg>

      {compact && (
        <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-500">
          <span>Peak {formatAxis(chart.max)}</span>
          <span>{points.length} closed</span>
          <span>Trough {formatAxis(chart.min)}</span>
        </div>
      )}
    </div>
  );
};

export const TelegramSignalScorecardWidget: React.FC<TelegramSignalScorecardWidgetProps> = ({
  apiBaseUrl,
  compact = false,
  refreshKey = 0,
  filters,
  onOpenScorecardPage,
  onOpenSignalCenter,
  onInspectSignal,
}) => {
  const [scope, setScope] = useState<TelegramScorecardScope>('ALL_AUTOMATED');
  const [riskPerSignalUsdt, setRiskPerSignalUsdt] = useState<number>(100);
  const [curveUnit, setCurveUnit] = useState<CurveUnit>('R');
  const [outcomeFilter, setOutcomeFilter] = useState<OutcomeFilter>('ALL');
  const [assetQuery, setAssetQuery] = useState<string>('');
  const [report, setReport] = useState<TelegramSignalScorecardReport | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [showClosedTable, setShowClosedTable] = useState<boolean>(!compact);
  const [replayTarget, setReplayTarget] = useState<TelegramScorecardClosedEntry | null>(null);

  const profileFilter = filters?.profile;
  const directionFilter = filters?.direction;
  const timeframeFilter = filters?.timeframe;
  const exchangeFilter = filters?.exchange;

  const {
    wsConnectionState,
    liveScorecard,
    liveSignalsSnapshot,
    liveTicks,
    signalPushVersion,
    subscribeMarketFeed,
  } = useAppState();

  const isDefaultUnfiltered =
    scope === 'ALL_AUTOMATED' &&
    riskPerSignalUsdt === 100 &&
    !profileFilter &&
    !directionFilter &&
    !timeframeFilter &&
    !exchangeFilter;

  const fetchScorecard = useCallback(async () => {
    setLoading(true);
    try {
      const data = await api.getTelegramSignalScorecard(apiBaseUrl, {
        scope,
        riskPerSignalUsdt,
        profile: profileFilter,
        direction: directionFilter,
        timeframe: timeframeFilter,
        exchange: exchangeFilter,
      });
      setReport(data);
      setError(null);
    } catch (e: unknown) {
      setError(
        e instanceof Error ? e.message : 'Failed to load Telegram Signal Performance Scorecard'
      );
    } finally {
      setLoading(false);
    }
  }, [
    apiBaseUrl,
    scope,
    riskPerSignalUsdt,
    profileFilter,
    directionFilter,
    timeframeFilter,
    exchangeFilter,
  ]);

  useEffect(() => {
    void fetchScorecard();
  }, [fetchScorecard, refreshKey]);

  // Apply server-pushed scorecard immediately when using default unfiltered scope
  useEffect(() => {
    if (liveScorecard && isDefaultUnfiltered) {
      setReport(liveScorecard);
      setError(null);
      setLoading(false);
    }
  }, [liveScorecard, isDefaultUnfiltered]);

  // Trigger silent scorecard reload on filtered views when signals publish or transition
  const lastPushVersionRef = useRef(signalPushVersion);
  useEffect(() => {
    if (signalPushVersion !== lastPushVersionRef.current) {
      lastPushVersionRef.current = signalPushVersion;
      if (!isDefaultUnfiltered || !liveScorecard) {
        void fetchScorecard();
      }
    }
  }, [signalPushVersion, isDefaultUnfiltered, liveScorecard, fetchScorecard]);

  const activeLiveSignals = useMemo(() => {
    const list = liveSignalsSnapshot ?? [];
    return list.filter((s) => {
      if (!ACTIVE_SIGNAL_STATES.has(s.state)) return false;
      if (profileFilter && !s.profiles.includes(profileFilter)) return false;
      if (directionFilter && s.direction !== directionFilter) return false;
      if (timeframeFilter && s.timeframe !== timeframeFilter) return false;
      if (exchangeFilter && s.preferredExchange !== exchangeFilter) return false;
      return true;
    });
  }, [liveSignalsSnapshot, profileFilter, directionFilter, timeframeFilter, exchangeFilter]);

  // Ensure active signals keep streaming real-time ticks
  useEffect(() => {
    for (const sig of activeLiveSignals) {
      subscribeMarketFeed(sig.canonicalAssetId, sig.preferredExchange);
    }
  }, [activeLiveSignals, subscribeMarketFeed]);

  const h = report?.headline;
  const c = report?.counts;
  const cov = report?.telegramCoverage;
  const closedTotal = c?.closedDecisiveTotal ?? 0;

  const derived = useMemo(
    () => computeDerivedCurveMetrics(report?.equityCurve ?? []),
    [report?.equityCurve]
  );

  const t3Share = closedTotal > 0 ? ((c?.target3Hits ?? 0) / closedTotal) * 100 : 0;
  const t2Share = closedTotal > 0 ? ((c?.target2PartialHits ?? 0) / closedTotal) * 100 : 0;
  const t1Share = closedTotal > 0 ? ((c?.target1PartialHits ?? 0) / closedTotal) * 100 : 0;
  const slShare = closedTotal > 0 ? ((c?.pureStopLosses ?? 0) / closedTotal) * 100 : 0;

  const rrCapturePct = useMemo(() => {
    if (
      h?.avgAchievedTargetRR === null ||
      h?.avgAchievedTargetRR === undefined ||
      h?.avgPlannedRR === null ||
      h?.avgPlannedRR === undefined ||
      h.avgPlannedRR <= 0
    ) {
      return null;
    }
    return Math.min(100, Math.round((h.avgAchievedTargetRR / h.avgPlannedRR) * 100));
  }, [h?.avgAchievedTargetRR, h?.avgPlannedRR]);

  const grossProfitShare = useMemo(() => {
    const gp = h?.grossProfitR ?? 0;
    const gl = h?.grossLossR ?? 0;
    if (gp + gl <= 0) return 0;
    return (gp / (gp + gl)) * 100;
  }, [h?.grossProfitR, h?.grossLossR]);

  const hitRateTone =
    h?.hitRatePct === null || h?.hitRatePct === undefined
      ? 'text-slate-300'
      : h.hitRatePct >= 50
        ? 'text-emerald-300'
        : h.hitRatePct >= 35
          ? 'text-amber-300'
          : 'text-rose-300';

  const pnlTone =
    h?.totalPnlR === null || h?.totalPnlR === undefined
      ? 'text-slate-300'
      : h.totalPnlR >= 0
        ? 'text-emerald-300'
        : 'text-rose-300';

  const telegramRouteText = !cov
    ? 'Checking Telegram route'
    : cov.targetKind === 'CHANNEL'
      ? 'Telegram Channel Connected'
      : cov.targetKind === 'GROUP'
        ? 'Telegram Group Connected'
        : cov.targetKind === 'DIRECT_BOT_CHAT'
          ? 'Telegram Bot DM Active'
          : 'Telegram Channel Not Configured';

  const telegramRouteTone = !cov
    ? 'text-slate-400'
    : cov.targetKind === 'CHANNEL' || cov.targetKind === 'GROUP'
      ? 'text-emerald-300'
      : 'text-amber-300';

  const profitFactorDisplay = useMemo(() => {
    if (!h || closedTotal === 0) return 'N/A';
    if (h.profitFactorR !== null) return `${formatNumber(h.profitFactorR, 2)}x`;
    if ((h.grossProfitR ?? 0) > 0 && (h.grossLossR ?? 0) === 0) return '∞';
    return 'N/A';
  }, [h, closedTotal]);

  const filteredClosedRows = useMemo(() => {
    const all = report?.recentClosedSignals ?? [];
    const q = assetQuery.trim().toUpperCase();
    const filtered = all.filter((entry) => {
      if (outcomeFilter !== 'ALL' && entry.outcome !== outcomeFilter) return false;
      if (
        q &&
        !entry.canonicalAssetId.toUpperCase().includes(q) &&
        !entry.signalId.toUpperCase().includes(q) &&
        !entry.preferredSymbol.toUpperCase().includes(q)
      ) {
        return false;
      }
      return true;
    });
    return compact ? filtered.slice(0, 5) : filtered;
  }, [report?.recentClosedSignals, outcomeFilter, assetQuery, compact]);

  return (
    <section className="bg-[#0C1425] border border-[#1E2E4A] rounded overflow-hidden">
      {/* Header Bar */}
      <div className="px-4 lg:px-5 py-3.5 border-b border-[#1A2844] flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
            <h2 className="text-[15px] font-semibold text-slate-100 tracking-tight">
              Telegram Signal Performance Scorecard
            </h2>
            <span className={`text-xs font-medium ${telegramRouteTone}`}>
              {telegramRouteText}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-400">
            <span>Closed automated targets only</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono tabular-nums text-slate-300">
              {cov
                ? `${cov.telegramDeliveredSignalsCount} sent to Telegram (${cov.telegramDeliveredClosedCount} closed)`
                : 'Loading coverage'}
            </span>
            {report?.computedAt && (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-mono tabular-nums text-slate-500">
                  Updated {formatTimestamp(report.computedAt)}
                </span>
              </>
            )}
            <span aria-hidden="true">·</span>
            <span
              className={`inline-flex items-center gap-1 font-mono ${
                wsConnectionState === 'connected' ? 'text-emerald-300' : 'text-amber-300'
              }`}
            >
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  wsConnectionState === 'connected' ? 'bg-emerald-400 animate-pulse' : 'bg-amber-400'
                }`}
              />
              {wsConnectionState === 'connected' ? 'Live WS' : wsConnectionState.toUpperCase()}
            </span>
          </div>
        </div>

        {/* Single-Line Interactive Controls */}
        <div className="flex flex-wrap items-center gap-2 text-xs shrink-0">
          <div
            className="inline-flex items-center rounded bg-[#080E1A] border border-[#1E2E4A] p-0.5"
            role="group"
            aria-label="Scorecard signal scope"
          >
            <button
              type="button"
              onClick={() => setScope('ALL_AUTOMATED')}
              className={`px-2.5 py-1 rounded text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                scope === 'ALL_AUTOMATED'
                  ? 'bg-[#172642] text-teal-300'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              All Automated
            </button>
            <button
              type="button"
              onClick={() => setScope('TELEGRAM_DELIVERED')}
              className={`px-2.5 py-1 rounded text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                scope === 'TELEGRAM_DELIVERED'
                  ? 'bg-[#172642] text-teal-300'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Telegram Sent
            </button>
          </div>

          <label className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded bg-[#080E1A] border border-[#1E2E4A] text-xs text-slate-400 whitespace-nowrap shrink-0">
            <span>1R Risk</span>
            <select
              aria-label="1R benchmark risk per closed signal"
              value={riskPerSignalUsdt}
              onChange={(e) => setRiskPerSignalUsdt(Number(e.target.value))}
              className="bg-transparent text-slate-100 font-mono tabular-nums focus:outline-none cursor-pointer"
            >
              {RISK_UNIT_OPTIONS.map((unit) => (
                <option key={unit} value={unit} className="bg-[#0C1425] text-slate-100">
                  ${unit.toLocaleString('en-US')}
                </option>
              ))}
            </select>
          </label>

          {!compact && (report?.recentClosedSignals.length ?? 0) > 0 && (
            <button
              type="button"
              onClick={() =>
                downloadClosedSignalsCsv(report?.recentClosedSignals ?? [], riskPerSignalUsdt)
              }
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded bg-[#080E1A] border border-[#1E2E4A] text-slate-300 hover:text-slate-100 hover:border-[#2E456E] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>Export CSV</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => void fetchScorecard()}
            disabled={loading}
            title="Refresh scorecard"
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded bg-[#080E1A] border border-[#1E2E4A] text-slate-300 hover:text-slate-100 hover:border-[#2E456E] transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span className="hidden sm:inline">Refresh</span>
          </button>

          {onOpenScorecardPage && (
            <button
              type="button"
              onClick={onOpenScorecardPage}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded bg-teal-600/15 border border-teal-500/35 text-teal-300 hover:bg-teal-600/25 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <span>Full Scorecard</span>
              <ArrowUpRight className="w-3.5 h-3.5" />
            </button>
          )}

          {!onOpenScorecardPage && onOpenSignalCenter && (
            <button
              type="button"
              onClick={onOpenSignalCenter}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded bg-teal-600/15 border border-teal-500/35 text-teal-300 hover:bg-teal-600/25 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <span>Signal Center</span>
              <ArrowUpRight className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="px-4 lg:px-5 py-2.5 border-b border-rose-500/30 bg-rose-950/30 text-xs text-rose-300">
          {error}
        </div>
      )}

      {/* Executive 3-Column Hairline-Divided Hero Strip (Single Elevation, Zero Nested Boxes) */}
      <div className="grid grid-cols-1 lg:grid-cols-3 divide-y lg:divide-y-0 lg:divide-x divide-[#1A2844]">
        {/* Column 1: Target Hit Rate */}
        <div className="p-4 lg:p-5 flex flex-col justify-between gap-4">
          <div>
            <div className="flex items-center justify-between text-xs text-slate-400">
              <span className="font-medium text-slate-300">Target Hit Rate</span>
              <span className="font-mono text-[11px] text-slate-500">≥ T1 before Stop-Loss</span>
            </div>

            <div className="mt-2.5 flex items-baseline justify-between gap-2">
              <div
                className={`text-3xl font-bold font-mono tabular-nums tracking-tight ${hitRateTone}`}
              >
                {fmtPct(h?.hitRatePct ?? null)}
              </div>
              <div className="text-xs font-mono tabular-nums text-slate-400">
                {closedTotal > 0
                  ? `${c?.targetHitTotal ?? 0} of ${closedTotal} closed`
                  : `${c?.activeSignals ?? 0} active tracked`}
              </div>
            </div>
          </div>

          <div className="space-y-2.5">
            <div className="h-2 w-full rounded-sm bg-[#131F36] overflow-hidden flex">
              {closedTotal > 0 && (
                <>
                  {t3Share > 0 && (
                    <div
                      style={{ width: `${t3Share}%` }}
                      className="bg-emerald-400 h-full"
                      title={`Full T3: ${c?.target3Hits ?? 0}`}
                    />
                  )}
                  {t2Share > 0 && (
                    <div
                      style={{ width: `${t2Share}%` }}
                      className="bg-teal-400 h-full"
                      title={`T2 Partial: ${c?.target2PartialHits ?? 0}`}
                    />
                  )}
                  {t1Share > 0 && (
                    <div
                      style={{ width: `${t1Share}%` }}
                      className="bg-sky-400 h-full"
                      title={`T1 Partial: ${c?.target1PartialHits ?? 0}`}
                    />
                  )}
                  {slShare > 0 && (
                    <div
                      style={{ width: `${slShare}%` }}
                      className="bg-rose-500 h-full"
                      title={`Stop-Loss: ${c?.pureStopLosses ?? 0}`}
                    />
                  )}
                </>
              )}
            </div>

            <div className="grid grid-cols-4 gap-2 text-xs font-mono tabular-nums">
              <div>
                <span className="text-emerald-300">T3</span>{' '}
                <span className="text-slate-200">{c?.target3Hits ?? 0}</span>
              </div>
              <div>
                <span className="text-teal-300">T2</span>{' '}
                <span className="text-slate-200">{c?.target2PartialHits ?? 0}</span>
              </div>
              <div>
                <span className="text-sky-300">T1</span>{' '}
                <span className="text-slate-200">{c?.target1PartialHits ?? 0}</span>
              </div>
              <div className="text-right">
                <span className="text-rose-300">SL</span>{' '}
                <span className="text-slate-200">{c?.pureStopLosses ?? 0}</span>
              </div>
            </div>

            <div className="pt-2.5 border-t border-[#15223D] flex items-center justify-between text-xs text-slate-400">
              <span>
                Full T3 rate{' '}
                <span className="font-mono tabular-nums text-slate-200">
                  {fmtPct(h?.fullT3RatePct ?? null)}
                </span>
              </span>
              <span>
                Net-positive{' '}
                <span className="font-mono tabular-nums text-slate-200">
                  {fmtPct(h?.netPositiveRatePct ?? null)}
                </span>
              </span>
            </div>
          </div>
        </div>

        {/* Column 2: Avg Risk-to-Reward Achieved */}
        <div className="p-4 lg:p-5 flex flex-col justify-between gap-4">
          <div>
            <div className="flex items-center justify-between text-xs text-slate-400">
              <span className="font-medium text-slate-300">Avg Risk-to-Reward Achieved</span>
              <span className="font-mono text-[11px] text-slate-500">Closed target hits</span>
            </div>

            <div className="mt-2.5 flex items-baseline justify-between gap-2">
              <div className="text-3xl font-bold font-mono tabular-nums tracking-tight text-teal-300">
                {fmtRatio(h?.avgAchievedTargetRR ?? null)}
              </div>
              <div className="text-xs font-mono tabular-nums text-slate-400">
                vs {fmtRatio(h?.avgPlannedRR ?? null)} planned
              </div>
            </div>
          </div>

          <div className="space-y-2.5">
            {/* R:R Capture Efficiency Bar */}
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[11px] text-slate-400">
                <span>Planned R:R Capture Efficiency</span>
                <span className="font-mono tabular-nums text-slate-200">
                  {rrCapturePct !== null ? `${rrCapturePct}%` : 'N/A'}
                </span>
              </div>
              <div className="h-1.5 w-full rounded-sm bg-[#131F36] overflow-hidden">
                {rrCapturePct !== null && (
                  <div
                    style={{ width: `${rrCapturePct}%` }}
                    className="h-full bg-teal-400"
                  />
                )}
              </div>
            </div>

            <div className="pt-2.5 border-t border-[#15223D] grid grid-cols-3 gap-2">
              <div>
                <div className="text-[11px] text-slate-500">Expectancy</div>
                <div
                  className={`mt-0.5 text-sm font-semibold font-mono tabular-nums ${
                    h?.avgRealizedR === null || h?.avgRealizedR === undefined
                      ? 'text-slate-400'
                      : h.avgRealizedR >= 0
                        ? 'text-emerald-300'
                        : 'text-rose-300'
                  }`}
                >
                  {fmtR(h?.avgRealizedR ?? null)}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-slate-500">Profit Factor</div>
                <div className="mt-0.5 text-sm font-semibold font-mono tabular-nums text-slate-200">
                  {profitFactorDisplay}
                </div>
              </div>
              <div className="text-right">
                <div className="text-[11px] text-slate-500">Best / Worst</div>
                <div className="mt-0.5 text-xs font-mono tabular-nums text-slate-300 whitespace-nowrap">
                  <span className="text-emerald-300">{fmtR(h?.bestSignalR ?? null)}</span>
                  <span className="text-slate-600"> / </span>
                  <span className="text-rose-300">{fmtR(h?.worstSignalR ?? null)}</span>
                </div>
              </div>
            </div>
          </div>
        </div>

        {/* Column 3: Total Closed Target PnL */}
        <div className="p-4 lg:p-5 flex flex-col justify-between gap-4">
          <div>
            <div className="flex items-center justify-between text-xs text-slate-400">
              <span className="font-medium text-slate-300">Total Closed Target PnL</span>
              <span className="font-mono text-[11px] text-slate-500">
                1R = ${riskPerSignalUsdt.toLocaleString('en-US')}
              </span>
            </div>

            <div className="mt-2.5 flex items-baseline justify-between gap-2">
              <div
                className={`text-3xl font-bold font-mono tabular-nums tracking-tight ${pnlTone}`}
              >
                {fmtUsdt(h?.totalBenchmarkPnlUsdt ?? null)}
              </div>
              <div className={`text-sm font-semibold font-mono tabular-nums ${pnlTone}`}>
                {fmtR(h?.totalPnlR ?? null)}
              </div>
            </div>

            <div className="mt-1 flex items-center justify-between text-xs text-slate-400">
              <span>
                1x Unleveraged{' '}
                <span className={`font-mono tabular-nums font-medium ${pnlTone}`}>
                  {fmtPct2(h?.totalPnlPct ?? null, true)}
                </span>
              </span>
              <span className="font-mono tabular-nums text-slate-400">
                Max DD {derived.maxDrawdownR !== null ? `-${formatNumber(derived.maxDrawdownR, 2)}R` : 'N/A'}
              </span>
            </div>
          </div>

          <div className="space-y-2.5">
            {compact && report && report.equityCurve.length > 0 ? (
              <div className="pt-1 border-t border-[#15223D]">
                <InstitutionalEquityChart points={report.equityCurve} unit="R" compact />
              </div>
            ) : (
              <>
                {/* Gross Profit vs Gross Loss Ratio */}
                <div className="space-y-1">
                  <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-400">
                    <span className="text-emerald-300">
                      Gross +{formatNumber(h?.grossProfitR ?? 0, 2)}R
                    </span>
                    <span className="text-rose-300">
                      Loss -{formatNumber(h?.grossLossR ?? 0, 2)}R
                    </span>
                  </div>
                  <div className="h-1.5 w-full rounded-sm bg-[#131F36] overflow-hidden flex">
                    {closedTotal > 0 && (
                      <>
                        <div
                          style={{ width: `${grossProfitShare}%` }}
                          className="h-full bg-emerald-400"
                        />
                        <div
                          style={{ width: `${Math.max(0, 100 - grossProfitShare)}%` }}
                          className="h-full bg-rose-500"
                        />
                      </>
                    )}
                  </div>
                </div>

                <div className="pt-2.5 border-t border-[#15223D] flex items-center justify-between text-xs text-slate-400">
                  <span>
                    Current streak{' '}
                    <span className={`font-mono tabular-nums font-semibold ${derived.streakTone}`}>
                      {derived.streakLabel}
                    </span>
                  </span>
                  <span className="font-mono tabular-nums text-slate-300">
                    Win {fmtR(derived.avgWinR)} · Loss {fmtR(derived.avgLossR)}
                  </span>
                </div>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Full Mode: Dedicated Interactive Cumulative PnL Curve + Risk Telemetry Strip */}
      {!compact && (
        <div className="border-t border-[#1A2844] grid grid-cols-1 xl:grid-cols-4 divide-y xl:divide-y-0 xl:divide-x divide-[#1A2844]">
          <div className="xl:col-span-3 p-4 lg:p-5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-xs font-semibold text-slate-200">
                  Cumulative Closed-Target Equity Curve
                </h3>
                <p className="text-[11px] text-slate-500">
                  Chronological progression across decisive closed automated targets (hover markers to inspect)
                </p>
              </div>
              <div
                className="inline-flex items-center rounded bg-[#080E1A] border border-[#1E2E4A] p-0.5 text-[11px]"
                role="group"
                aria-label="Equity curve metric unit"
              >
                {(
                  [
                    { id: 'R', label: 'Net R' },
                    { id: 'USDT', label: 'Benchmark $' },
                    { id: 'PCT', label: '1x Return %' },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setCurveUnit(tab.id)}
                    className={`px-2.5 py-1 rounded font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      curveUnit === tab.id
                        ? 'bg-[#172642] text-teal-300'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            </div>

            {report && report.equityCurve.length > 0 ? (
              <InstitutionalEquityChart points={report.equityCurve} unit={curveUnit} />
            ) : (
              <div className="py-8 px-4 rounded bg-[#080E1A] border border-[#15223D] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 text-xs">
                <div className="space-y-1 max-w-xl">
                  <div className="font-medium text-slate-200">
                    {scope === 'TELEGRAM_DELIVERED'
                      ? 'Waiting for first Telegram-delivered signal to close cleanly'
                      : 'Waiting for first automated signal to reach T1–T3 or Stop-Loss'}
                  </div>
                  <p className="text-slate-400 leading-relaxed">
                    Currently tracking{' '}
                    <span className="font-mono tabular-nums text-teal-300">
                      {c?.activeSignals ?? 0} active signal{(c?.activeSignals ?? 0) === 1 ? '' : 's'}
                    </span>{' '}
                    on closed candles. Equity curve and headline PnL remain strictly unfabricated until a
                    decisive close occurs.
                  </p>
                </div>
                {onOpenSignalCenter && (
                  <button
                    type="button"
                    onClick={onOpenSignalCenter}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded bg-teal-600 hover:bg-teal-500 text-slate-950 font-medium whitespace-nowrap shrink-0 cursor-pointer self-start sm:self-center"
                  >
                    <span>Monitor Active Signals</span>
                    <ArrowUpRight className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Right Risk & Coverage Telemetry Column */}
          <div className="p-4 lg:p-5 space-y-3 bg-[#09101E] text-xs">
            <h3 className="font-semibold text-slate-200">Risk &amp; Delivery Coverage</h3>
            <dl className="divide-y divide-[#15223D] font-mono tabular-nums">
              <div className="py-2 flex items-center justify-between gap-2">
                <dt className="font-sans text-slate-400">Total Published</dt>
                <dd className="text-slate-100">{c?.totalSignals ?? 0}</dd>
              </div>
              <div className="py-2 flex items-center justify-between gap-2">
                <dt className="font-sans text-slate-400">Active Monitoring</dt>
                <dd className="text-teal-300">{c?.activeSignals ?? 0}</dd>
              </div>
              <div className="py-2 flex items-center justify-between gap-2">
                <dt className="font-sans text-slate-400">Closed Decisive</dt>
                <dd className="text-slate-100">{closedTotal}</dd>
              </div>
              <div className="py-2 flex items-center justify-between gap-2">
                <dt className="font-sans text-slate-400">Telegram Sent</dt>
                <dd className="text-emerald-300">
                  {cov?.telegramDeliveredSignalsCount ?? 0} / {cov?.totalPublishedInScope ?? 0}
                </dd>
              </div>
              <div className="py-2 flex items-center justify-between gap-2">
                <dt className="font-sans text-slate-400">Max Drawdown (R)</dt>
                <dd className="text-rose-300">
                  {derived.maxDrawdownR !== null ? `-${formatNumber(derived.maxDrawdownR, 2)}R` : 'N/A'}
                </dd>
              </div>
              <div className="py-2 flex items-center justify-between gap-2">
                <dt className="font-sans text-slate-400">Excluded Non-Decisive</dt>
                <dd className="text-slate-300">{c?.excludedNonDecisive ?? 0}</dd>
              </div>
            </dl>
            <div className="text-[11px] font-mono tabular-nums text-slate-500">
              Exp {c?.expired ?? 0} · Inv {c?.invalidated ?? 0} · Amb {c?.ambiguous ?? 0} · Man{' '}
              {c?.manualClosed ?? 0}
            </div>
          </div>
        </div>
      )}

      {/* Live Active Signals Target Proximity Strip (Real-Time WebSocket Feed) */}
      {!compact && activeLiveSignals.length > 0 && (
        <div className="border-t border-[#1A2844] px-4 lg:px-5 py-3.5 space-y-2.5 bg-[#0A1120]">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2">
              <span className="inline-block w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
              <span className="font-semibold text-slate-200">
                Active Signals Live Proximity ({activeLiveSignals.length} tracking live price vs T1–T3 / Stop-Loss)
              </span>
            </div>
            {onOpenSignalCenter && (
              <button
                type="button"
                onClick={onOpenSignalCenter}
                className="text-[11px] text-teal-400 hover:text-teal-300 inline-flex items-center gap-1 cursor-pointer"
              >
                Inspect All <ArrowUpRight className="w-3 h-3" />
              </button>
            )}
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3">
            {activeLiveSignals.slice(0, 4).map((sig) => (
              <div
                key={sig.signalId}
                onClick={onInspectSignal ? () => onInspectSignal(sig.signalId) : onOpenSignalCenter}
                className={`rounded border border-[#1A2844] bg-[#080E1A] p-3 space-y-2 ${
                  onInspectSignal || onOpenSignalCenter ? 'cursor-pointer hover:border-[#2E456E]' : ''
                }`}
              >
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-semibold text-slate-100">
                    {sig.canonicalAssetId}{' '}
                    <span className={sig.direction === 'LONG' ? 'text-emerald-300' : 'text-rose-300'}>
                      {sig.direction}
                    </span>{' '}
                    <span className="text-slate-500 font-normal">· {sig.timeframe}</span>
                  </span>
                  <span className="text-[10px] font-mono text-teal-300">{sig.state}</span>
                </div>
                <LiveSignalProximityBar signal={sig} liveTicks={liveTicks} compact />
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Closed Automated Targets Ledger */}
      <div className="border-t border-[#1A2844] px-4 lg:px-5 py-3.5 space-y-3">
        {closedTotal === 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
            <div>
              <span className="text-slate-200 font-medium">
                {scope === 'TELEGRAM_DELIVERED'
                  ? 'No Telegram-delivered automated signals have closed decisively yet.'
                  : 'No automated research signals have closed decisively yet.'}
              </span>{' '}
              Headline metrics stay <span className="font-mono text-slate-300">N/A</span> until at least
              one active signal completes T1–T3 or Stop-Loss.
            </div>
            <div className="flex flex-wrap items-center gap-3 font-mono tabular-nums text-[11px] text-slate-400 shrink-0">
              <span>Published {c?.totalSignals ?? 0}</span>
              <span className="text-teal-300">Active {c?.activeSignals ?? 0}</span>
              <span>Excluded {c?.excludedNonDecisive ?? 0}</span>
            </div>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex flex-wrap items-center gap-3">
                <span className="font-semibold text-slate-200">
                  Closed Automated Targets Ledger ({filteredClosedRows.length}
                  {closedTotal > filteredClosedRows.length ? ` of ${closedTotal}` : ''})
                </span>
                {!compact && (
                  <div
                    className="inline-flex items-center rounded bg-[#080E1A] border border-[#1E2E4A] p-0.5 text-[11px]"
                    role="group"
                    aria-label="Filter closed targets by outcome"
                  >
                    {(
                      [
                        { id: 'ALL', label: 'All' },
                        { id: 'TARGET_3', label: 'Full T3' },
                        { id: 'TARGET_2_PARTIAL_STOP', label: 'T2' },
                        { id: 'TARGET_1_PARTIAL_STOP', label: 'T1' },
                        { id: 'STOP_LOSS', label: 'SL' },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setOutcomeFilter(opt.id)}
                        className={`px-2 py-0.5 rounded font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                          outcomeFilter === opt.id
                            ? 'bg-[#172642] text-teal-300'
                            : 'text-slate-400 hover:text-slate-200'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="flex items-center gap-2">
                {!compact && (
                  <label className="relative flex items-center">
                    <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 pointer-events-none" />
                    <input
                      type="text"
                      value={assetQuery}
                      onChange={(e) => setAssetQuery(e.target.value)}
                      placeholder="Filter asset or ID..."
                      aria-label="Filter closed targets by asset or signal ID"
                      className="pl-8 pr-2.5 py-1 bg-[#080E1A] border border-[#1E2E4A] rounded text-xs text-slate-200 placeholder:text-slate-500 w-44 focus:outline-none focus:border-teal-500/50"
                    />
                  </label>
                )}

                {compact && (
                  <button
                    type="button"
                    onClick={() => setShowClosedTable((prev) => !prev)}
                    className="inline-flex items-center gap-1 text-xs text-teal-400 hover:text-teal-300 whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    {showClosedTable ? (
                      <>
                        Hide Ledger <ChevronUp className="w-3.5 h-3.5" />
                      </>
                    ) : (
                      <>
                        Show Closed Ledger <ChevronDown className="w-3.5 h-3.5" />
                      </>
                    )}
                  </button>
                )}
              </div>
            </div>

            {showClosedTable && (
              <>
                {/* Mobile Touch Cards (< sm) */}
                <div className="sm:hidden divide-y divide-[#15223D] border border-[#1A2844] rounded bg-[#080E1A]">
                  {filteredClosedRows.length === 0 ? (
                    <div className="py-6 px-3 text-center text-xs text-slate-500">
                      No closed automated targets match the current filter.
                    </div>
                  ) : (
                    filteredClosedRows.map((entry) => {
                      const meta = outcomeMeta(entry.outcome);
                      const isPos = entry.realizedR >= 0;
                      return (
                        <button
                          key={entry.signalId}
                          type="button"
                          onClick={() => setReplayTarget(entry)}
                          className="w-full min-h-[56px] px-3 py-3 text-left flex items-center justify-between gap-3 hover:bg-[#111C33] active:bg-[#15223D] transition-colors cursor-pointer"
                        >
                          <div className="min-w-0 space-y-1">
                            <div className="flex items-center gap-2 text-xs">
                              <span className="font-semibold text-slate-100">
                                {entry.canonicalAssetId}
                              </span>
                              <span
                                className={`font-mono text-[11px] ${
                                  entry.direction === 'LONG' ? 'text-emerald-300' : 'text-rose-300'
                                }`}
                              >
                                {entry.direction}
                              </span>
                              <span className="text-[11px] font-mono text-slate-500">
                                {entry.preferredExchange.toUpperCase()} · {entry.timeframe}
                              </span>
                            </div>
                            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] font-mono">
                              <span className={`font-medium ${meta.tone}`}>{meta.label}</span>
                              <span className="text-slate-400">
                                R:R{' '}
                                {entry.achievedTargetRR > 0
                                  ? fmtRatio(entry.achievedTargetRR)
                                  : '0.00'}
                              </span>
                              <span className="text-slate-500">{formatTimestamp(entry.closedAt)}</span>
                            </div>
                          </div>

                          <div className="shrink-0 text-right space-y-1">
                            <div
                              className={`text-xs font-mono tabular-nums font-semibold ${
                                isPos ? 'text-emerald-300' : 'text-rose-300'
                              }`}
                            >
                              {fmtR(entry.realizedR)}
                            </div>
                            <div className="inline-flex items-center gap-1 text-[10px] font-medium text-teal-400">
                              <Play className="w-2.5 h-2.5" />
                              <span>Replay</span>
                            </div>
                          </div>
                        </button>
                      );
                    })
                  )}
                </div>

                {/* Desktop Ledger Table (>= sm) */}
                <div className="hidden sm:block overflow-x-auto border border-[#1A2844] rounded">
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="border-b border-[#1A2844] text-slate-400 text-left bg-[#080E1A]">
                        <th className="py-2.5 px-3 font-medium">Signal</th>
                        <th className="py-2.5 px-2.5 font-medium">Venue · TF</th>
                        <th className="py-2.5 px-2.5 font-medium">Outcome</th>
                        <th className="py-2.5 px-2.5 font-medium text-right">Planned R:R</th>
                        <th className="py-2.5 px-2.5 font-medium text-right">Achieved R:R</th>
                        <th className="py-2.5 px-2.5 font-medium text-right">Realized R</th>
                        <th className="py-2.5 px-2.5 font-medium text-right">1x PnL %</th>
                        <th className="py-2.5 px-2.5 font-medium text-right">Benchmark</th>
                        <th className="py-2.5 px-2.5 font-medium text-center">Telegram</th>
                        <th className="py-2.5 px-2.5 font-medium text-right">Closed</th>
                        <th className="py-2.5 px-3 font-medium text-right">Replay</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#15223D]">
                      {filteredClosedRows.length === 0 ? (
                        <tr>
                          <td colSpan={11} className="py-6 text-center text-slate-500">
                            No closed automated targets match the current filter.
                          </td>
                        </tr>
                      ) : (
                        filteredClosedRows.map((entry) => {
                          const meta = outcomeMeta(entry.outcome);
                          const isPos = entry.realizedR >= 0;
                          return (
                            <tr
                              key={entry.signalId}
                              onClick={() => setReplayTarget(entry)}
                              className="hover:bg-[#111C33] transition-colors cursor-pointer group"
                            >
                              <td className="py-2.5 px-3 whitespace-nowrap">
                                <span className="font-semibold text-slate-100">
                                  {entry.canonicalAssetId}
                                </span>{' '}
                                <span
                                  className={`text-[11px] font-mono ${
                                    entry.direction === 'LONG' ? 'text-emerald-300' : 'text-rose-300'
                                  }`}
                                >
                                  {entry.direction}
                                </span>
                              </td>
                              <td className="py-2.5 px-2.5 whitespace-nowrap text-slate-400 font-mono text-[11px]">
                                {entry.preferredExchange.toUpperCase()} · {entry.timeframe}
                              </td>
                              <td
                                className={`py-2.5 px-2.5 whitespace-nowrap font-mono text-[11px] font-medium ${meta.tone}`}
                              >
                                {meta.label}
                              </td>
                              <td className="py-2.5 px-2.5 text-right font-mono tabular-nums text-slate-400 whitespace-nowrap">
                                {fmtRatio(entry.plannedRR)}
                              </td>
                              <td className="py-2.5 px-2.5 text-right font-mono tabular-nums text-slate-200 whitespace-nowrap">
                                {entry.achievedTargetRR > 0 ? fmtRatio(entry.achievedTargetRR) : '0.00'}
                              </td>
                              <td
                                className={`py-2.5 px-2.5 text-right font-mono tabular-nums font-medium whitespace-nowrap ${
                                  isPos ? 'text-emerald-300' : 'text-rose-300'
                                }`}
                              >
                                {fmtR(entry.realizedR)}
                              </td>
                              <td
                                className={`py-2.5 px-2.5 text-right font-mono tabular-nums whitespace-nowrap ${
                                  isPos ? 'text-emerald-300' : 'text-rose-300'
                                }`}
                              >
                                {fmtPct2(entry.realizedPnlPct, true)}
                              </td>
                              <td
                                className={`py-2.5 px-2.5 text-right font-mono tabular-nums whitespace-nowrap ${
                                  isPos ? 'text-emerald-300' : 'text-rose-300'
                                }`}
                              >
                                {fmtUsdt(entry.benchmarkPnlUsdt)}
                              </td>
                              <td className="py-2.5 px-2.5 text-center whitespace-nowrap font-mono text-[11px]">
                                {entry.telegramDelivered ? (
                                  <span className="text-emerald-300">Delivered</span>
                                ) : (
                                  <span className="text-slate-500">—</span>
                                )}
                              </td>
                              <td className="py-2.5 px-2.5 text-right font-mono tabular-nums text-slate-400 whitespace-nowrap">
                                {formatTimestamp(entry.closedAt)}
                              </td>
                              <td className="py-2.5 px-3 text-right whitespace-nowrap">
                                <span className="inline-flex items-center gap-1 text-[11px] font-medium text-teal-400 group-hover:text-teal-300">
                                  <Play className="w-3 h-3" />
                                  <span>Chart</span>
                                </span>
                              </td>
                            </tr>
                          );
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </>
        )}
      </div>

      {/* Institutional Methodology Footer */}
      <div className="px-4 lg:px-5 py-2.5 border-t border-[#1A2844] bg-[#080E1A] flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
        <span>
          Conservative equal-thirds R accounting · Excludes expired, invalidated &amp; ambiguous closes
          · Benchmark USDT is research-only.
        </span>
        <span className="font-mono text-slate-400">
          signal_approved=false · execution_enabled=false
        </span>
      </div>

      <SignalReplayDrawer
        apiBaseUrl={apiBaseUrl}
        signalId={replayTarget?.signalId ?? null}
        closedEntryFallback={replayTarget}
        onClose={() => setReplayTarget(null)}
        onInspectSignalCenter={
          onInspectSignal
            ? (id) => {
                setReplayTarget(null);
                onInspectSignal(id);
              }
            : onOpenSignalCenter
              ? () => {
                  setReplayTarget(null);
                  onOpenSignalCenter();
                }
              : undefined
        }
      />
    </section>
  );
};

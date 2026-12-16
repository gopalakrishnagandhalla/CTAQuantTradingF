import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  Pause,
  Play,
  RotateCcw,
  SkipForward,
  X,
} from 'lucide-react';
import type {
  OhlcvCandle,
  SignalReplayMarker,
  SignalReplayReport,
  TelegramScorecardClosedEntry,
} from '../types/market.ts';
import { api } from '../utils/api.ts';
import { formatNumber, formatPrice, formatTimestamp } from '../utils/format.ts';

interface SignalReplayDrawerProps {
  apiBaseUrl: string;
  signalId: string | null;
  closedEntryFallback?: TelegramScorecardClosedEntry | null;
  onClose: () => void;
  onInspectSignalCenter?: (signalId: string) => void;
}

function markerColors(tone: SignalReplayMarker['tone']): {
  stroke: string;
  fill: string;
  text: string;
  badgeClass: string;
} {
  switch (tone) {
    case 'emerald':
      return {
        stroke: '#34d399',
        fill: '#065f46',
        text: '#a7f3d0',
        badgeClass: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300',
      };
    case 'sky':
      return {
        stroke: '#38bdf8',
        fill: '#075985',
        text: '#bae6fd',
        badgeClass: 'border-sky-500/40 bg-sky-500/15 text-sky-300',
      };
    case 'rose':
      return {
        stroke: '#fb7185',
        fill: '#881337',
        text: '#fecdd3',
        badgeClass: 'border-rose-500/40 bg-rose-500/15 text-rose-300',
      };
    case 'amber':
      return {
        stroke: '#fbbf24',
        fill: '#78350f',
        text: '#fde68a',
        badgeClass: 'border-amber-500/40 bg-amber-500/15 text-amber-300',
      };
    case 'teal':
    default:
      return {
        stroke: '#2dd4bf',
        fill: '#115e59',
        text: '#99f6e4',
        badgeClass: 'border-teal-500/40 bg-teal-500/15 text-teal-300',
      };
  }
}

function shortMarkerBadge(kind: SignalReplayMarker['kind'], label: string): string {
  if (kind === 'PUBLISHED') return 'PUB';
  if (kind === 'ENTRY') return 'ENTRY';
  if (kind === 'T1') return 'T1';
  if (kind === 'T2') return 'T2';
  if (kind === 'T3') return 'T3';
  if (kind === 'STOP_LOSS') return 'SL';
  return label.slice(0, 6);
}

function computeBarR(
  candle: OhlcvCandle,
  refEntry: number,
  stopLoss: number,
  direction: 'LONG' | 'SHORT'
): number | null {
  const risk = Math.abs(refEntry - stopLoss);
  if (!Number.isFinite(risk) || risk <= 0) return null;
  const diff = direction === 'LONG' ? candle.close - refEntry : refEntry - candle.close;
  return Number((diff / risk).toFixed(2));
}

export const SignalReplayDrawer: React.FC<SignalReplayDrawerProps> = ({
  apiBaseUrl,
  signalId,
  closedEntryFallback,
  onClose,
  onInspectSignalCenter,
}) => {
  const [replay, setReplay] = useState<SignalReplayReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [replayStep, setReplayStep] = useState<number>(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [inspectIdx, setInspectIdx] = useState<number | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);

  useEffect(() => {
    if (!signalId) {
      setReplay(null);
      setIsPlaying(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(null);
    setIsPlaying(false);

    void api
      .getSignalReplay(apiBaseUrl, signalId)
      .then((data) => {
        if (cancelled) return;
        setReplay(data);
        const total = data.candles.length;
        setReplayStep(total > 0 ? total - 1 : 0);
        // Auto-focus final outcome marker if available
        const lastMarker = [...data.markers]
          .reverse()
          .find((m) => m.candleIndex !== null);
        setInspectIdx(lastMarker?.candleIndex ?? (total > 0 ? total - 1 : null));
      })
      .catch((e: unknown) => {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : 'Failed to load signal replay');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [apiBaseUrl, signalId]);

  // Escape key closes drawer cleanly
  useEffect(() => {
    if (!signalId) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [signalId, onClose]);

  // Auto-step playback timer when playing
  useEffect(() => {
    if (!isPlaying || !replay || replay.candles.length === 0) return;
    const maxIdx = replay.candles.length - 1;
    const timer = window.setInterval(() => {
      setReplayStep((prev) => {
        if (prev >= maxIdx) {
          setIsPlaying(false);
          return maxIdx;
        }
        const next = prev + 1;
        setInspectIdx(next);
        return next;
      });
    }, 180);
    return () => window.clearInterval(timer);
  }, [isPlaying, replay]);

  const candles = replay?.candles ?? [];
  const sig = replay?.signal ?? null;
  const markers = replay?.markers ?? [];

  const chartGeom = useMemo(() => {
    if (!sig || candles.length === 0) return null;

    const width = 880;
    const height = 380;
    const padLeft = 16;
    const padRight = 96;
    const padTop = 30;
    const padBottom = 34;
    const plotW = width - padLeft - padRight;
    const plotH = height - padTop - padBottom;

    const prices: number[] = [
      sig.entryZoneLow,
      sig.entryZoneHigh,
      sig.referenceEntry,
      sig.stopLossReference,
      ...sig.targets.map((t) => t.price),
    ];
    for (const c of candles) {
      prices.push(c.low, c.high);
    }

    const rawMin = Math.min(...prices);
    const rawMax = Math.max(...prices);
    const padRange = (rawMax - rawMin || rawMax * 0.02 || 1) * 0.08;
    const minP = rawMin - padRange;
    const maxP = rawMax + padRange;
    const span = maxP - minP || 1;

    const toY = (price: number) => padTop + plotH - ((price - minP) / span) * plotH;
    const stepW = plotW / Math.max(candles.length, 1);
    const toX = (idx: number) => padLeft + (idx + 0.5) * stepW;
    const candleW = Math.max(2, Math.min(9, stepW * 0.62));

    const entryTopY = Math.min(toY(sig.entryZoneLow), toY(sig.entryZoneHigh));
    const entryBottomY = Math.max(toY(sig.entryZoneLow), toY(sig.entryZoneHigh));
    const gridPrices = [maxP - padRange * 0.5, (maxP + minP) / 2, minP + padRange * 0.5];

    return {
      width,
      height,
      padLeft,
      padRight,
      padTop,
      padBottom,
      plotW,
      plotH,
      stepW,
      candleW,
      toX,
      toY,
      entryTopY,
      entryBottomY,
      gridPrices,
    };
  }, [sig, candles]);

  const handlePointerInspect = useCallback(
    (clientX: number) => {
      if (!svgRef.current || !chartGeom || candles.length === 0) return;
      const rect = svgRef.current.getBoundingClientRect();
      if (rect.width <= 0) return;
      const svgX = ((clientX - rect.left) / rect.width) * chartGeom.width;
      const rawIdx = Math.floor((svgX - chartGeom.padLeft) / chartGeom.stepW);
      const clamped = Math.max(0, Math.min(candles.length - 1, rawIdx));
      setInspectIdx(clamped);
    },
    [chartGeom, candles.length]
  );

  const jumpToMarker = (marker: SignalReplayMarker) => {
    if (marker.candleIndex === null) return;
    setIsPlaying(false);
    setReplayStep((prev) => Math.max(prev, marker.candleIndex ?? prev));
    setInspectIdx(marker.candleIndex);
  };

  if (!signalId) return null;

  const activeCandle =
    inspectIdx !== null && candles[inspectIdx]
      ? candles[inspectIdx]
      : candles[replayStep] ?? null;
  const activeCandleR =
    activeCandle && sig
      ? computeBarR(activeCandle, sig.referenceEntry, sig.stopLossReference, sig.direction)
      : null;

  const activeCandleMarkers =
    inspectIdx !== null ? markers.filter((m) => m.candleIndex === inspectIdx) : [];

  const titleAsset = sig?.canonicalAssetId ?? closedEntryFallback?.canonicalAssetId ?? signalId;
  const titleDir = sig?.direction ?? closedEntryFallback?.direction ?? 'LONG';
  const titleTf = sig?.timeframe ?? closedEntryFallback?.timeframe ?? '15m';
  const titleEx = sig?.preferredExchange ?? closedEntryFallback?.preferredExchange;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-stretch justify-end bg-black/75 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label={`Visual Signal Replay for ${signalId}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full sm:max-w-4xl h-[93dvh] sm:h-full bg-[#0C1425] border-t sm:border-t-0 sm:border-l border-[#1E2E4A] rounded-t-2xl sm:rounded-none flex flex-col overflow-hidden shadow-2xl">
        {/* Mobile bottom-sheet drag indicator */}
        <div className="sm:hidden pt-2.5 pb-1 flex justify-center shrink-0">
          <div className="w-10 h-1.5 rounded-full bg-slate-700" />
        </div>

        {/* Sticky Drawer Header */}
        <div className="px-4 lg:px-5 py-3 border-b border-[#1A2844] flex items-center justify-between gap-3 shrink-0 bg-[#0A1120]">
          <div className="min-w-0 space-y-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-slate-100 truncate">
                {titleAsset}/USDT Signal Replay
              </h2>
              <span
                className={`text-xs font-mono font-semibold ${
                  titleDir === 'LONG' ? 'text-emerald-300' : 'text-rose-300'
                }`}
              >
                {titleDir}
              </span>
              <span className="text-xs font-mono text-slate-400">
                {titleEx ? `${titleEx.toUpperCase()} · ` : ''}
                {titleTf}
              </span>
            </div>
            <div className="text-[11px] font-mono text-slate-400 truncate">
              {signalId} · {sig?.state ?? closedEntryFallback?.outcome ?? 'LOADING'} ·{' '}
              signal_approved=false
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {onInspectSignalCenter && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onInspectSignalCenter(signalId);
                }}
                className="hidden sm:inline-flex items-center gap-1 px-3 min-h-[38px] rounded bg-[#132038] hover:bg-[#1C2E52] border border-[#243656] text-xs font-medium text-teal-300 whitespace-nowrap cursor-pointer"
              >
                <span>Signal Center</span>
                <ArrowUpRight className="w-3.5 h-3.5" />
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close signal replay drawer"
              className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded border border-[#1E2E4A] bg-[#080E1A] text-slate-300 hover:text-white hover:border-[#2E456E] cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Scrollable Body */}
        <div className="flex-1 overflow-y-auto p-4 lg:p-5 space-y-4">
          {loading && (
            <div className="py-16 text-center text-xs text-slate-400">
              Loading closed candles &amp; exact trigger timeline for {signalId}...
            </div>
          )}

          {error && (
            <div className="p-4 rounded border border-rose-500/40 bg-rose-950/40 text-xs text-rose-200">
              {error}
            </div>
          )}

          {!loading && replay && sig && (
            <>
              {/* Outcome & Key Levels KPI Strip */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                <div className="p-3 rounded border border-[#1A2844] bg-[#080E1A]">
                  <div className="text-[11px] text-slate-400">Realized Outcome</div>
                  <div
                    className={`mt-1 text-base font-bold font-mono tabular-nums ${
                      (replay.realizedR ?? 0) >= 0 ? 'text-emerald-300' : 'text-rose-300'
                    }`}
                  >
                    {replay.realizedR !== null
                      ? `${replay.realizedR >= 0 ? '+' : ''}${formatNumber(replay.realizedR, 2)}R`
                      : sig.resolvedOutcome ?? sig.state}
                  </div>
                  <div className="text-[11px] font-mono text-slate-500 mt-0.5">
                    {(sig.targetsObserved ?? []).length > 0
                      ? `Targets: ${(sig.targetsObserved ?? []).join(' · ')}`
                      : 'No targets hit'}
                  </div>
                </div>

                <div className="p-3 rounded border border-[#1A2844] bg-[#080E1A]">
                  <div className="text-[11px] text-slate-400">Entry Zone / Trigger</div>
                  <div className="mt-1 text-sm font-semibold font-mono tabular-nums text-teal-300">
                    {formatPrice(sig.entryObservedPrice ?? sig.referenceEntry)}
                  </div>
                  <div className="text-[11px] font-mono text-slate-500 mt-0.5 truncate">
                    Zone {formatPrice(sig.entryZoneLow)}–{formatPrice(sig.entryZoneHigh)}
                  </div>
                </div>

                <div className="p-3 rounded border border-[#1A2844] bg-[#080E1A]">
                  <div className="text-[11px] text-slate-400">Stop-Loss Ref</div>
                  <div className="mt-1 text-sm font-semibold font-mono tabular-nums text-rose-300">
                    {formatPrice(sig.stopLossReference)}
                  </div>
                  <div className="text-[11px] font-mono text-slate-500 mt-0.5">
                    Distance {sig.stopDistancePct.toFixed(2)}%
                  </div>
                </div>

                <div className="p-3 rounded border border-[#1A2844] bg-[#080E1A]">
                  <div className="text-[11px] text-slate-400">Achieved vs Planned</div>
                  <div className="mt-1 text-sm font-semibold font-mono tabular-nums text-slate-100">
                    {replay.achievedTargetRR !== null ? `${replay.achievedTargetRR.toFixed(2)}R` : '0.00R'}{' '}
                    <span className="text-slate-500 font-normal">
                      / {sig.riskRewardRatio.toFixed(2)}R
                    </span>
                  </div>
                  <div className="text-[11px] font-mono text-slate-500 mt-0.5">
                    {candles.length} closed bars ({replay.candlesSource.toLowerCase().replace('_', ' ')})
                  </div>
                </div>
              </div>

              {/* Interactive Candlestick Replay Canvas */}
              <div className="rounded border border-[#1E2E4A] bg-[#080E1A] p-3 space-y-3">
                {/* Bar Crosshair Readout */}
                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono tabular-nums min-h-[24px]">
                  {activeCandle ? (
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-slate-300">
                      <span className="text-slate-400">{formatTimestamp(activeCandle.closeTime)}</span>
                      <span>
                        O <strong className="text-slate-100">{formatPrice(activeCandle.open)}</strong>
                      </span>
                      <span>
                        H <strong className="text-emerald-300">{formatPrice(activeCandle.high)}</strong>
                      </span>
                      <span>
                        L <strong className="text-rose-300">{formatPrice(activeCandle.low)}</strong>
                      </span>
                      <span>
                        C <strong className="text-slate-100">{formatPrice(activeCandle.close)}</strong>
                      </span>
                      {activeCandleR !== null && (
                        <span className={activeCandleR >= 0 ? 'text-teal-300' : 'text-rose-300'}>
                          Bar {activeCandleR >= 0 ? '+' : ''}
                          {activeCandleR.toFixed(2)}R
                        </span>
                      )}
                    </div>
                  ) : (
                    <span className="text-slate-500">
                      Closed exchange candles unavailable for historical replay window.
                    </span>
                  )}

                  {activeCandleMarkers.length > 0 && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {activeCandleMarkers.map((m) => (
                        <span
                          key={m.id}
                          className={`px-1.5 py-0.5 rounded border text-[10px] font-semibold ${markerColors(m.tone).badgeClass}`}
                        >
                          {m.label}
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                {chartGeom && candles.length > 0 ? (
                  <div className="relative touch-pan-y">
                    <svg
                      ref={svgRef}
                      viewBox={`0 0 ${chartGeom.width} ${chartGeom.height}`}
                      className="w-full h-[240px] sm:h-[340px] select-none cursor-crosshair"
                      role="img"
                      aria-label={`Interactive candlestick replay chart for ${sig.canonicalAssetId}`}
                      onMouseMove={(e) => handlePointerInspect(e.clientX)}
                      onClick={(e) => handlePointerInspect(e.clientX)}
                      onTouchMove={(e) => {
                        if (e.touches[0]) handlePointerInspect(e.touches[0].clientX);
                      }}
                    >
                      {/* Horizontal price gridlines */}
                      {chartGeom.gridPrices.map((gp, i) => {
                        const y = chartGeom.toY(gp);
                        return (
                          <g key={i}>
                            <line
                              x1={chartGeom.padLeft}
                              x2={chartGeom.width - chartGeom.padRight}
                              y1={y}
                              y2={y}
                              stroke="#13203A"
                              strokeWidth="1"
                            />
                            <text
                              x={chartGeom.width - chartGeom.padRight + 8}
                              y={y + 3.5}
                              fill="#64748B"
                              fontSize="10"
                              fontFamily="IBM Plex Mono, monospace"
                            >
                              {formatPrice(gp)}
                            </text>
                          </g>
                        );
                      })}

                      {/* Entry Zone Band */}
                      <rect
                        x={chartGeom.padLeft}
                        y={chartGeom.entryTopY}
                        width={chartGeom.plotW}
                        height={Math.max(4, chartGeom.entryBottomY - chartGeom.entryTopY)}
                        fill="#14B8A6"
                        fillOpacity="0.14"
                      />

                      {/* Reference Entry Line */}
                      <line
                        x1={chartGeom.padLeft}
                        x2={chartGeom.width - chartGeom.padRight}
                        y1={chartGeom.toY(sig.referenceEntry)}
                        y2={chartGeom.toY(sig.referenceEntry)}
                        stroke="#2DD4BF"
                        strokeDasharray="4 4"
                        strokeWidth="1.2"
                      />
                      <text
                        x={chartGeom.width - chartGeom.padRight + 8}
                        y={chartGeom.toY(sig.referenceEntry) + 3.5}
                        fill="#2DD4BF"
                        fontSize="10"
                        fontWeight="600"
                        fontFamily="IBM Plex Mono, monospace"
                      >
                        ENT {formatPrice(sig.referenceEntry)}
                      </text>

                      {/* Stop-Loss Reference Line */}
                      <line
                        x1={chartGeom.padLeft}
                        x2={chartGeom.width - chartGeom.padRight}
                        y1={chartGeom.toY(sig.stopLossReference)}
                        y2={chartGeom.toY(sig.stopLossReference)}
                        stroke="#FB7185"
                        strokeDasharray="5 3"
                        strokeWidth="1.5"
                      />
                      <text
                        x={chartGeom.width - chartGeom.padRight + 8}
                        y={chartGeom.toY(sig.stopLossReference) + 3.5}
                        fill="#FB7185"
                        fontSize="10"
                        fontWeight="600"
                        fontFamily="IBM Plex Mono, monospace"
                      >
                        SL {formatPrice(sig.stopLossReference)}
                      </text>

                      {/* T1 / T2 / T3 Target Lines */}
                      {sig.targets.map((t) => {
                        const ty = chartGeom.toY(t.price);
                        const hit = (sig.targetsObserved ?? []).includes(t.level);
                        const color =
                          t.level === 'T3' ? '#34D399' : t.level === 'T2' ? '#2DD4BF' : '#38BDF8';
                        return (
                          <g key={t.level}>
                            <line
                              x1={chartGeom.padLeft}
                              x2={chartGeom.width - chartGeom.padRight}
                              y1={ty}
                              y2={ty}
                              stroke={color}
                              strokeDasharray={hit ? undefined : '4 4'}
                              strokeOpacity={hit ? 0.9 : 0.45}
                              strokeWidth={hit ? '1.6' : '1'}
                            />
                            <text
                              x={chartGeom.width - chartGeom.padRight + 8}
                              y={ty + 3.5}
                              fill={color}
                              fontSize="10"
                              fontWeight={hit ? '700' : '500'}
                              fontFamily="IBM Plex Mono, monospace"
                            >
                              {t.level} {formatPrice(t.price)}
                            </text>
                          </g>
                        );
                      })}

                      {/* Candlesticks (dim bars past replayStep) */}
                      {candles.map((c, idx) => {
                        const cx = chartGeom.toX(idx);
                        const openY = chartGeom.toY(c.open);
                        const closeY = chartGeom.toY(c.close);
                        const highY = chartGeom.toY(c.high);
                        const lowY = chartGeom.toY(c.low);
                        const bull = c.close >= c.open;
                        const fill = bull ? '#10B981' : '#F43F5E';
                        const visible = idx <= replayStep;
                        const bodyTop = Math.min(openY, closeY);
                        const bodyH = Math.max(1.5, Math.abs(closeY - openY));

                        return (
                          <g key={c.openTime} opacity={visible ? 1 : 0.16}>
                            <line
                              x1={cx}
                              x2={cx}
                              y1={highY}
                              y2={lowY}
                              stroke={fill}
                              strokeWidth="1.2"
                            />
                            <rect
                              x={cx - chartGeom.candleW / 2}
                              y={bodyTop}
                              width={chartGeom.candleW}
                              height={bodyH}
                              fill={fill}
                              rx="0.5"
                            />
                          </g>
                        );
                      })}

                      {/* Lifecycle Trigger Milestone Markers */}
                      {markers.map((m, mIdx) => {
                        if (m.candleIndex === null || m.candleIndex > replayStep) return null;
                        const mx = chartGeom.toX(m.candleIndex);
                        const candle = candles[m.candleIndex];
                        const anchorPrice = m.price ?? candle?.close ?? sig.referenceEntry;
                        const my = chartGeom.toY(anchorPrice);
                        const colors = markerColors(m.tone);
                        const tagY = 14 + (mIdx % 2) * 14;
                        return (
                          <g key={m.id}>
                            <line
                              x1={mx}
                              x2={mx}
                              y1={chartGeom.padTop}
                              y2={chartGeom.height - chartGeom.padBottom}
                              stroke={colors.stroke}
                              strokeDasharray="2 3"
                              strokeOpacity="0.6"
                              strokeWidth="1"
                            />
                            <circle
                              cx={mx}
                              cy={my}
                              r="5"
                              fill={colors.fill}
                              stroke={colors.stroke}
                              strokeWidth="2"
                            />
                            <rect
                              x={mx - 19}
                              y={tagY - 10}
                              width="38"
                              height="14"
                              rx="3"
                              fill={colors.fill}
                              stroke={colors.stroke}
                              strokeWidth="0.8"
                            />
                            <text
                              x={mx}
                              y={tagY + 0.5}
                              textAnchor="middle"
                              fill={colors.text}
                              fontSize="9"
                              fontWeight="700"
                              fontFamily="IBM Plex Mono, monospace"
                            >
                              {shortMarkerBadge(m.kind, m.label)}
                            </text>
                          </g>
                        );
                      })}

                      {/* Interactive Crosshair Vertical Guide */}
                      {inspectIdx !== null && candles[inspectIdx] && (
                        <line
                          x1={chartGeom.toX(inspectIdx)}
                          x2={chartGeom.toX(inspectIdx)}
                          y1={chartGeom.padTop}
                          y2={chartGeom.height - chartGeom.padBottom}
                          stroke="#94A3B8"
                          strokeDasharray="3 3"
                          strokeOpacity="0.7"
                          strokeWidth="1"
                        />
                      )}

                      {/* X-Axis Timestamps */}
                      <text
                        x={chartGeom.padLeft}
                        y={chartGeom.height - 8}
                        fill="#64748B"
                        fontSize="10"
                        fontFamily="IBM Plex Mono, monospace"
                      >
                        {formatTimestamp(candles[0].openTime)}
                      </text>
                      <text
                        x={chartGeom.width - chartGeom.padRight}
                        y={chartGeom.height - 8}
                        textAnchor="end"
                        fill="#64748B"
                        fontSize="10"
                        fontFamily="IBM Plex Mono, monospace"
                      >
                        {formatTimestamp(candles[candles.length - 1].closeTime)}
                      </text>
                    </svg>
                  </div>
                ) : (
                  <div className="py-10 text-center text-xs text-slate-400">
                    Candle history for this timeframe is not available from upstream right now. Trade
                    levels &amp; lifecycle timestamps remain preserved below.
                  </div>
                )}

                {/* Replay Scrub & Milestone Jump Controls */}
                {candles.length > 1 && (
                  <div className="pt-2 border-t border-[#15223D] space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            if (replayStep >= candles.length - 1) {
                              const startIdx = Math.max(0, (markers[0]?.candleIndex ?? 5) - 3);
                              setReplayStep(startIdx);
                            }
                            setIsPlaying((p) => !p);
                          }}
                          className="inline-flex items-center gap-1.5 px-3 min-h-[40px] rounded bg-teal-600 hover:bg-teal-500 text-slate-950 font-semibold text-xs cursor-pointer whitespace-nowrap"
                        >
                          {isPlaying ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
                          <span>{isPlaying ? 'Pause' : 'Replay'}</span>
                        </button>

                        <button
                          type="button"
                          aria-label="Step back one candle"
                          onClick={() => {
                            setIsPlaying(false);
                            setReplayStep((s) => {
                              const next = Math.max(0, s - 1);
                              setInspectIdx(next);
                              return next;
                            });
                          }}
                          className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded border border-[#1E2E4A] bg-[#0C1425] text-slate-300 hover:text-white cursor-pointer"
                        >
                          <ChevronLeft className="w-4 h-4" />
                        </button>

                        <button
                          type="button"
                          aria-label="Step forward one candle"
                          onClick={() => {
                            setIsPlaying(false);
                            setReplayStep((s) => {
                              const next = Math.min(candles.length - 1, s + 1);
                              setInspectIdx(next);
                              return next;
                            });
                          }}
                          className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded border border-[#1E2E4A] bg-[#0C1425] text-slate-300 hover:text-white cursor-pointer"
                        >
                          <ChevronRight className="w-4 h-4" />
                        </button>

                        <button
                          type="button"
                          onClick={() => {
                            setIsPlaying(false);
                            const startIdx = Math.max(0, (markers[0]?.candleIndex ?? 4) - 2);
                            setReplayStep(startIdx);
                            setInspectIdx(startIdx);
                          }}
                          className="inline-flex items-center gap-1 px-2.5 min-h-[40px] rounded border border-[#1E2E4A] bg-[#0C1425] text-slate-300 hover:text-white text-xs cursor-pointer whitespace-nowrap"
                        >
                          <RotateCcw className="w-3.5 h-3.5" />
                          <span className="hidden sm:inline">Rewind</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => {
                            setIsPlaying(false);
                            setReplayStep(candles.length - 1);
                            setInspectIdx(candles.length - 1);
                          }}
                          className="inline-flex items-center gap-1 px-2.5 min-h-[40px] rounded border border-[#1E2E4A] bg-[#0C1425] text-slate-300 hover:text-white text-xs cursor-pointer whitespace-nowrap"
                        >
                          <SkipForward className="w-3.5 h-3.5" />
                          <span>Full</span>
                        </button>
                      </div>

                      <div className="text-[11px] font-mono tabular-nums text-slate-400">
                        Bar {replayStep + 1} / {candles.length}
                      </div>
                    </div>

                    <input
                      type="range"
                      min={0}
                      max={candles.length - 1}
                      value={replayStep}
                      aria-label="Replay bar position"
                      onChange={(e) => {
                        setIsPlaying(false);
                        const val = Number(e.target.value);
                        setReplayStep(val);
                        setInspectIdx(val);
                      }}
                      className="w-full accent-teal-400 cursor-pointer h-2"
                    />

                    {/* Clickable Milestone Jump Buttons */}
                    {markers.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5 pt-1">
                        <span className="text-[11px] text-slate-500 mr-1">Jump to:</span>
                        {markers.map((m) => (
                          <button
                            key={m.id}
                            type="button"
                            disabled={m.candleIndex === null}
                            onClick={() => jumpToMarker(m)}
                            className={`px-2.5 py-1.5 min-h-[34px] rounded border text-[11px] font-mono transition-colors cursor-pointer disabled:opacity-40 ${
                              inspectIdx === m.candleIndex
                                ? markerColors(m.tone).badgeClass
                                : 'border-[#1E2E4A] bg-[#0C1425] text-slate-300 hover:border-[#2E456E]'
                            }`}
                          >
                            {m.label}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Lifecycle Milestone Audit Timeline + Execution Quality */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                <div className="p-3.5 rounded border border-[#1A2844] bg-[#080E1A] space-y-2.5">
                  <div className="font-semibold text-slate-200">Exact Trigger Timeline</div>
                  <div className="divide-y divide-[#15223D]">
                    {sig.stateHistory.map((h, i) => (
                      <div key={i} className="py-2 flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="font-mono text-[11px] text-teal-300 font-semibold">
                            {h.toState}
                          </div>
                          <div className="text-[11px] text-slate-400 leading-snug mt-0.5">
                            {h.reason}
                          </div>
                        </div>
                        <div className="text-right font-mono tabular-nums text-[11px] text-slate-400 shrink-0">
                          <div>{h.observedPrice !== undefined && h.observedPrice !== null ? formatPrice(h.observedPrice) : '—'}</div>
                          <div className="text-slate-500">{formatTimestamp(h.at)}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="p-3.5 rounded border border-[#1A2844] bg-[#080E1A] space-y-2.5">
                  <div className="font-semibold text-slate-200">Targets &amp; Execution Telemetry</div>
                  <dl className="divide-y divide-[#15223D] font-mono tabular-nums text-[11px]">
                    {sig.targets.map((t) => {
                      const hit = (sig.targetsObserved ?? []).includes(t.level);
                      return (
                        <div key={t.level} className="py-1.5 flex items-center justify-between gap-2">
                          <dt className={hit ? 'text-emerald-300 font-semibold' : 'text-slate-400'}>
                            {t.label} ({t.rrMultiple.toFixed(1)}R)
                          </dt>
                          <dd className={hit ? 'text-emerald-300 font-semibold' : 'text-slate-200'}>
                            {formatPrice(t.price)} {hit ? '· HIT' : ''}
                          </dd>
                        </div>
                      );
                    })}
                    <div className="py-1.5 flex items-center justify-between gap-2">
                      <dt className="font-sans text-slate-400">Spread / Slippage</dt>
                      <dd className="text-slate-200">
                        {sig.spreadBps !== null ? `${sig.spreadBps.toFixed(2)} bps` : 'n/a'} /{' '}
                        {sig.estimatedSlippageBps !== null
                          ? `${sig.estimatedSlippageBps.toFixed(2)} bps`
                          : 'n/a'}
                      </dd>
                    </div>
                    <div className="py-1.5 flex items-center justify-between gap-2">
                      <dt className="font-sans text-slate-400">Verification ID</dt>
                      <dd className="text-slate-300">{sig.verificationId}</dd>
                    </div>
                  </dl>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};

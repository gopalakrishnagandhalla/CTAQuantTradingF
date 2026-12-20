import React, { useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type {
  FairValueGap,
  IndicatorSeriesPoint,
  OhlcvCandle,
  ResearchSetupResult,
  StreamTickerTick,
  SwingPoint,
  Timeframe,
} from '../types/market.ts';
import { formatAgeMs, formatPrice, formatTimestamp } from '../utils/format.ts';
import { detectChartEventMarkers } from '../utils/chartEventMarkers.ts';
import {
  computeLiveCandleCheck,
  formatAxisTime,
  formatCountdown,
} from '../utils/liveCandleCheck.ts';

interface CandlestickChartProps {
  candles: OhlcvCandle[];
  formingCandle?: OhlcvCandle | null;
  liveTick?: StreamTickerTick | null;
  timeframe?: Timeframe;
  wsConnectionState?: string;
  onCandleClosed?: () => void;
  titleLabel?: string;
  series?: IndicatorSeriesPoint[];
  swings?: SwingPoint[];
  fvgs?: FairValueGap[];
  setup?: ResearchSetupResult | null;
  timezone?: string;
  height?: number;
}

export const CandlestickChart: React.FC<CandlestickChartProps> = ({
  candles,
  formingCandle = null,
  liveTick = null,
  timeframe,
  wsConnectionState,
  onCandleClosed,
  titleLabel,
  series = [],
  swings = [],
  fvgs = [],
  setup = null,
  timezone = 'Asia/Kolkata',
  height = 380,
}) => {
  const [visibleBars, setVisibleBars] = useState<number>(90);
  const [showEmas, setShowEmas] = useState(true);
  const [showBb, setShowBb] = useState(false);
  const [showFvg, setShowFvg] = useState(true);
  const [showVolMarkers, setShowVolMarkers] = useState(true);
  const [showVolSpikes, setShowVolSpikes] = useState(true);
  const [showStdDev, setShowStdDev] = useState(true);
  const [showLive, setShowLive] = useState(true);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [hoverPriceY, setHoverPriceY] = useState<number | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const notifiedBarCloseRef = useRef<string | null>(null);
  const mountedAtRef = useRef<number>(Date.now());

  const hasLiveSource = Boolean(liveTick || formingCandle || timeframe);

  // Tick 1s clock for countdown timer & live feed stale detection
  useEffect(() => {
    if (!hasLiveSource) return;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [hasLiveSource]);

  const liveCheck = useMemo(
    () =>
      computeLiveCandleCheck({
        closedCandles: candles,
        formingCandle,
        liveTick,
        timeframe,
        setup,
        nowMs,
      }),
    [candles, formingCandle, liveTick, timeframe, setup, nowMs]
  );

  // Fire onCandleClosed at most once per bar rollover (wait 2s past closeTime for exchange settlement)
  useEffect(() => {
    if (!onCandleClosed || liveCheck.barCloseTime === null) return;
    const rolloverAge = nowMs - liveCheck.barCloseTime;
    if (rolloverAge < 2000 || rolloverAge > 120_000) return;
    // Avoid immediate spurious fire on stale snapshot mounted long after close
    if (liveCheck.barCloseTime < mountedAtRef.current - 5000) return;
    const key = `${titleLabel ?? 'chart'}:${timeframe ?? ''}:${liveCheck.barCloseTime}`;
    if (notifiedBarCloseRef.current === key) return;
    notifiedBarCloseRef.current = key;
    onCandleClosed();
  }, [onCandleClosed, liveCheck.barCloseTime, nowMs, titleLabel, timeframe]);

  const eventMarkers = useMemo(() => {
    const activeForming = showLive ? liveCheck.formingCandle : null;
    const fullTimeline = activeForming ? [...candles, activeForming] : candles;
    return detectChartEventMarkers(fullTimeline);
  }, [candles, showLive, liveCheck.formingCandle]);

  const sliceInfo = useMemo(() => {
    const start = Math.max(0, candles.length - visibleBars);
    const slicedCandles = candles.slice(start);
    const slicedSeries = series.length === candles.length ? series.slice(start) : [];
    const activeForming = showLive ? liveCheck.formingCandle : null;
    const displayCandles = activeForming ? [...slicedCandles, activeForming] : slicedCandles;
    return {
      start,
      closedCount: slicedCandles.length,
      hasFormingBar: Boolean(activeForming),
      candles: displayCandles,
      series: slicedSeries,
    };
  }, [candles, series, visibleBars, showLive, liveCheck.formingCandle]);

  const visibleMarkerStats = useMemo(() => {
    const endFull = sliceInfo.start + sliceInfo.candles.length;
    let shocks = 0;
    let expansions = 0;
    let squeezes = 0;
    let highSpikes = 0;
    let extremeSpikes = 0;
    let sd2 = 0;
    let sd3 = 0;
    for (const m of eventMarkers.volatilityMarkers) {
      if (m.index >= sliceInfo.start && m.index < endFull) {
        if (m.kind === 'VOL_SHOCK') shocks++;
        else if (m.kind === 'VOL_EXPANSION') expansions++;
        else squeezes++;
      }
    }
    for (const sd of eventMarkers.stdDevMarkers) {
      if (sd.index >= sliceInfo.start && sd.index < endFull) {
        if (sd.kind === 'STDDEV_EXPANSION_3SIG') sd3++;
        else sd2++;
      }
    }
    for (const s of eventMarkers.volumeSpikes) {
      if (s.index >= sliceInfo.start && s.index < endFull) {
        if (s.kind === 'VOL_SPIKE_EXTREME') extremeSpikes++;
        else highSpikes++;
      }
    }
    return { shocks, expansions, squeezes, sd2, sd3, highSpikes, extremeSpikes };
  }, [eventMarkers, sliceInfo.start, sliceInfo.candles.length]);

  const liveVolBreach =
    showVolMarkers &&
    liveCheck.livePrice !== null &&
    ((eventMarkers.upperVolThresholdPrice !== null &&
      liveCheck.livePrice >= eventMarkers.upperVolThresholdPrice) ||
      (eventMarkers.lowerVolThresholdPrice !== null &&
        liveCheck.livePrice <= eventMarkers.lowerVolThresholdPrice));

  const liveStdDevZ = useMemo(() => {
    if (
      !showStdDev ||
      liveCheck.livePrice === null ||
      lastClosedCloseForSigma(candles) === null ||
      eventMarkers.currentReturnStdDevPct === null ||
      eventMarkers.currentReturnStdDevPct <= 1e-8
    ) {
      return null;
    }
    const ref = lastClosedCloseForSigma(candles)!;
    const retPct = ((liveCheck.livePrice - ref) / ref) * 100;
    return retPct / eventMarkers.currentReturnStdDevPct;
  }, [showStdDev, liveCheck.livePrice, candles, eventMarkers.currentReturnStdDevPct]);

  function lastClosedCloseForSigma(list: OhlcvCandle[]): number | null {
    const last = list.length > 0 ? list[list.length - 1] : null;
    return last && Number.isFinite(last.close) && last.close > 0 ? last.close : null;
  }

  const width = 960;
  const padLeft = 14;
  const padRight = 88;
  const padTop = 18;
  const volumeHeight = 60;
  const axisBottomHeight = 20;
  const chartHeight = height - padTop - volumeHeight - axisBottomHeight - 16;
  const plotW = width - padLeft - padRight;
  const plotBottomY = padTop + chartHeight;
  const volTopY = plotBottomY + 12;
  const volBottomY = volTopY + volumeHeight;

  const { minPrice, maxPrice, maxVol } = useMemo(() => {
    let minP = Infinity;
    let maxP = -Infinity;
    let maxV = 0;

    for (const c of sliceInfo.candles) {
      if (c.low < minP) minP = c.low;
      if (c.high > maxP) maxP = c.high;
      if (c.volume > maxV) maxV = c.volume;
    }

    if (showLive && liveCheck.livePrice !== null && Number.isFinite(liveCheck.livePrice)) {
      if (liveCheck.livePrice < minP) minP = liveCheck.livePrice;
      if (liveCheck.livePrice > maxP) maxP = liveCheck.livePrice;
    }

    if (setup && setup.validGeometry) {
      for (const level of [setup.referenceEntry, setup.stopLossReference, setup.targetReference]) {
        if (level !== null && Number.isFinite(level)) {
          if (level < minP) minP = level;
          if (level > maxP) maxP = level;
        }
      }
    }

    if (!Number.isFinite(minP) || !Number.isFinite(maxP) || minP === maxP) {
      return { minPrice: 0, maxPrice: 1, maxVol: 1 };
    }
    const pad = (maxP - minP) * 0.06;
    return { minPrice: minP - pad, maxPrice: maxP + pad, maxVol: maxV || 1 };
  }, [sliceInfo.candles, setup, showLive, liveCheck.livePrice]);

  if (sliceInfo.candles.length === 0) {
    return (
      <div className="flex items-center justify-center h-64 bg-[#0B1222] border border-[#1E2E4A] rounded text-sm text-slate-400">
        No closed OHLCV candles available to plot.
      </div>
    );
  }

  const count = sliceInfo.candles.length;
  const stepX = plotW / Math.max(count, 1);
  const candleW = Math.max(2, Math.min(stepX * 0.65, 11));

  const xFor = (i: number) => padLeft + i * stepX + stepX / 2;
  const yForPrice = (p: number) =>
    padTop + ((maxPrice - p) / Math.max(maxPrice - minPrice, 1e-12)) * chartHeight;
  const priceForY = (y: number) =>
    maxPrice - ((y - padTop) / Math.max(chartHeight, 1)) * (maxPrice - minPrice);
  const yForVol = (v: number) =>
    volBottomY - (v / maxVol) * volumeHeight;

  const buildPolyline = (getter: (pt: IndicatorSeriesPoint) => number | null): string => {
    const pts: string[] = [];
    sliceInfo.series.forEach((pt, idx) => {
      const val = getter(pt);
      if (val !== null && Number.isFinite(val)) {
        pts.push(`${xFor(idx).toFixed(1)},${yForPrice(val).toFixed(1)}`);
      }
    });
    return pts.join(' ');
  };

  const priceTicks = Array.from({ length: 5 }, (_, i) => {
    const ratio = i / 4;
    return maxPrice - ratio * (maxPrice - minPrice);
  });

  const timeTickIndices = (() => {
    if (count <= 1) return [0];
    const desired = 5;
    const idxs = new Set<number>();
    for (let i = 0; i < desired; i++) {
      idxs.add(Math.round((i / (desired - 1)) * (count - 1)));
    }
    return Array.from(idxs).sort((a, b) => a - b);
  })();

  const activeIdx = hoverIdx !== null && hoverIdx < count ? hoverIdx : count - 1;
  const activeFullIdx = sliceInfo.start + activeIdx;
  const hoveredCandle = sliceInfo.candles[activeIdx];
  const hoveredSeries =
    activeIdx < sliceInfo.series.length ? sliceInfo.series[activeIdx] : undefined;
  const hoveredVolMarker = eventMarkers.byIndexVolatility.get(activeFullIdx) ?? null;
  const hoveredVolSpike = eventMarkers.byIndexVolume.get(activeFullIdx) ?? null;
  const hoveredRelVol = eventMarkers.byIndexRelVolume.get(activeFullIdx) ?? null;
  const hoveredTrRatio = eventMarkers.byIndexTrAtrRatio.get(activeFullIdx) ?? null;
  const hoveredStdDev = eventMarkers.byIndexStdDev.get(activeFullIdx) ?? null;
  const hoveredZScore = eventMarkers.byIndexZScore.get(activeFullIdx) ?? null;

  const lastClosedCandle =
    candles.length > 0 ? candles[candles.length - 1] : null;
  const liveLineColor =
    liveCheck.feedState === 'STALE'
      ? '#F59E0B'
      : liveCheck.deltaFromClose !== null && liveCheck.deltaFromClose < 0
        ? '#EF4444'
        : '#10B981';

  const feedBadgeStyle =
    liveCheck.feedState === 'LIVE_WS'
      ? 'text-emerald-300 border-emerald-500/40 bg-emerald-950/35'
      : liveCheck.feedState === 'LIVE_REST'
        ? 'text-teal-300 border-teal-500/40 bg-teal-950/35'
        : liveCheck.feedState === 'STALE'
          ? 'text-amber-300 border-amber-500/40 bg-amber-950/35'
          : 'text-slate-300 border-[#243656] bg-[#101A30]';

  const feedBadgeLabel =
    liveCheck.feedState === 'LIVE_WS'
      ? 'LIVE WS'
      : liveCheck.feedState === 'LIVE_REST'
        ? 'LIVE REST'
        : liveCheck.feedState === 'STALE'
          ? 'FEED STALE'
          : 'SNAPSHOT';

  const showLivePriceLine =
    showLive &&
    liveCheck.livePrice !== null &&
    Number.isFinite(liveCheck.livePrice) &&
    (liveCheck.livePriceSource === 'WEBSOCKET' ||
      liveCheck.livePriceSource === 'REST_FALLBACK' ||
      liveCheck.livePriceSource === 'FORMING_CANDLE');

  const hoverCrosshairPrice =
    hoverPriceY !== null && hoverPriceY >= padTop && hoverPriceY <= plotBottomY
      ? priceForY(hoverPriceY)
      : null;

  return (
    <div className="bg-[#0B1222] border border-[#1E2E4A] rounded p-3 space-y-2">
      {/* Live Candle Check Strip */}
      {hasLiveSource && (
        <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[#1A2844] text-[11px]">
          <div className="flex flex-wrap items-center gap-2.5">
            {titleLabel && (
              <span className="font-semibold text-slate-100 tracking-wide">{titleLabel}</span>
            )}
            <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded border font-mono ${feedBadgeStyle}`}>
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  liveCheck.feedState === 'LIVE_WS'
                    ? 'bg-emerald-400 animate-pulse'
                    : liveCheck.feedState === 'LIVE_REST'
                      ? 'bg-teal-400 animate-pulse'
                      : liveCheck.feedState === 'STALE'
                        ? 'bg-amber-400'
                        : 'bg-slate-500'
                }`}
              />
              {feedBadgeLabel}
            </span>

            {liveCheck.livePrice !== null && (
              <span className="font-mono tabular text-slate-100">
                Live{' '}
                <strong
                  className={
                    liveCheck.deltaFromClose !== null
                      ? liveCheck.deltaFromClose >= 0
                        ? 'text-emerald-300'
                        : 'text-rose-300'
                      : 'text-slate-100'
                  }
                >
                  {formatPrice(liveCheck.livePrice)}
                </strong>
                {liveCheck.deltaFromClosePct !== null && (
                  <span
                    className={`ml-1.5 ${
                      liveCheck.deltaFromClosePct >= 0 ? 'text-emerald-400' : 'text-rose-400'
                    }`}
                  >
                    {liveCheck.deltaFromClosePct >= 0 ? '+' : ''}
                    {liveCheck.deltaFromClosePct.toFixed(2)}% vs close
                  </span>
                )}
              </span>
            )}

            {liveCheck.tickAgeMs !== null && (
              <span className="font-mono tabular text-slate-400">
                Tick {formatAgeMs(liveCheck.tickAgeMs)} ago
              </span>
            )}

            {liveCheck.countdownMs !== null && (
              <span
                className={`font-mono tabular ${
                  liveCheck.barExpired ? 'text-amber-300' : 'text-slate-300'
                }`}
              >
                {liveCheck.barExpired ? 'Bar closed — syncing' : `Close in ${formatCountdown(liveCheck.countdownMs)}`}
              </span>
            )}

            {liveVolBreach && (
              <span className="px-1.5 py-0.5 rounded bg-amber-950/60 border border-amber-500/50 text-amber-300 font-mono font-semibold">
                LIVE VOL BREACH ({eventMarkers.volatilityThresholdMultiplier}× ATR)
              </span>
            )}

            {liveStdDevZ !== null && Math.abs(liveStdDevZ) >= eventMarkers.stdDev2SigMultiplier && (
              <span
                className={`px-1.5 py-0.5 rounded border font-mono font-semibold ${
                  Math.abs(liveStdDevZ) >= eventMarkers.stdDev3SigMultiplier
                    ? 'bg-fuchsia-950/60 border-fuchsia-500/50 text-fuchsia-300'
                    : 'bg-sky-950/60 border-sky-500/50 text-sky-300'
                }`}
              >
                LIVE {liveStdDevZ >= 0 ? '+' : ''}
                {liveStdDevZ.toFixed(1)}σ
              </span>
            )}

            {wsConnectionState && wsConnectionState !== 'connected' && !liveTick && (
              <span className="font-mono text-amber-300/90">WS {wsConnectionState}</span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 font-mono tabular">
            {liveCheck.setupProximity && (
              <>
                {liveCheck.setupProximity.entryDeltaPct !== null && (
                  <span className="text-teal-300">
                    Entry {liveCheck.setupProximity.entryDeltaPct >= 0 ? '+' : ''}
                    {liveCheck.setupProximity.entryDeltaPct.toFixed(2)}%
                  </span>
                )}
                {liveCheck.setupProximity.stopDeltaPct !== null && (
                  <span
                    className={
                      liveCheck.setupProximity.stopBreached
                        ? 'px-1.5 py-0.5 rounded bg-rose-950/60 border border-rose-500/50 text-rose-300 font-semibold'
                        : 'text-rose-300/90'
                    }
                  >
                    {liveCheck.setupProximity.stopBreached
                      ? 'SL BREACHED'
                      : `SL buf ${liveCheck.setupProximity.stopDeltaPct.toFixed(2)}%`}
                  </span>
                )}
                {liveCheck.setupProximity.targetDeltaPct !== null && (
                  <span
                    className={
                      liveCheck.setupProximity.targetReached
                        ? 'px-1.5 py-0.5 rounded bg-emerald-950/60 border border-emerald-500/50 text-emerald-300 font-semibold'
                        : 'text-emerald-300/90'
                    }
                  >
                    {liveCheck.setupProximity.targetReached
                      ? 'TP REACHED'
                      : `TP rem ${liveCheck.setupProximity.targetDeltaPct.toFixed(2)}%`}
                  </span>
                )}
              </>
            )}

            {onCandleClosed && (
              <button
                type="button"
                onClick={onCandleClosed}
                title="Refresh verified closed candles"
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-[#243656] bg-[#101A30] text-slate-300 hover:text-slate-100 hover:border-teal-500/40 cursor-pointer"
              >
                <RefreshCw className="w-3 h-3" />
                Sync
              </button>
            )}
          </div>
        </div>
      )}

      {/* OHLCV Readout & Chart Controls */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[#1A2844] text-xs">
        <div className="flex flex-wrap items-center gap-3 text-slate-300 tabular">
          <span className="text-slate-400">
            {formatTimestamp(hoveredCandle.openTime, timezone)}
            {!hoveredCandle.isClosed && (
              <span className="ml-1.5 px-1.5 py-0.5 text-[10px] rounded bg-amber-950/50 border border-amber-500/40 text-amber-300 font-mono">
                FORMING
              </span>
            )}
          </span>
          <span>O {formatPrice(hoveredCandle.open)}</span>
          <span>H {formatPrice(hoveredCandle.high)}</span>
          <span>L {formatPrice(hoveredCandle.low)}</span>
          <span className={hoveredCandle.close >= hoveredCandle.open ? 'text-emerald-400' : 'text-rose-400'}>
            C {formatPrice(hoveredCandle.close)}
          </span>
          <span className="text-slate-400">
            Vol {hoveredCandle.volume.toLocaleString('en-US', { maximumFractionDigits: 2 })}
          </span>
          {hoveredSeries?.ema20 !== null && hoveredSeries?.ema20 !== undefined && (
            <span className="text-teal-400">EMA20 {formatPrice(hoveredSeries.ema20)}</span>
          )}
          {hoveredSeries?.ema50 !== null && hoveredSeries?.ema50 !== undefined && (
            <span className="text-amber-400">EMA50 {formatPrice(hoveredSeries.ema50)}</span>
          )}
          {hoveredVolMarker ? (
            <span
              className={`font-mono font-semibold ${
                hoveredVolMarker.kind === 'VOL_SHOCK'
                  ? 'text-rose-300'
                  : hoveredVolMarker.kind === 'VOL_EXPANSION'
                    ? 'text-amber-300'
                    : 'text-sky-300'
              }`}
            >
              {hoveredVolMarker.kind === 'VOL_SHOCK'
                ? `SHOCK ${hoveredVolMarker.trAtrRatio.toFixed(1)}×ATR`
                : hoveredVolMarker.kind === 'VOL_EXPANSION'
                  ? `VOL EXP ${hoveredVolMarker.trAtrRatio.toFixed(1)}×ATR`
                  : `SQUEEZE ${hoveredVolMarker.atrPct.toFixed(2)}%`}
              {hoveredVolMarker.isProvisional ? '*' : ''}
            </span>
          ) : (
            hoveredTrRatio !== null && (
              <span className="text-slate-500 font-mono">TR {hoveredTrRatio.toFixed(1)}×ATR</span>
            )
          )}
          {hoveredVolSpike ? (
            <span
              className={`font-mono font-semibold ${
                hoveredVolSpike.kind === 'VOL_SPIKE_EXTREME' ? 'text-purple-300' : 'text-amber-300'
              }`}
            >
              {hoveredVolSpike.kind === 'VOL_SPIKE_EXTREME' ? 'EXT ' : ''}RVOL {hoveredVolSpike.relativeVolume.toFixed(1)}×
              {hoveredVolSpike.isProvisional ? '*' : ''}
            </span>
          ) : (
            hoveredRelVol !== null && (
              <span className="text-slate-500 font-mono">RVOL {hoveredRelVol.toFixed(1)}×</span>
            )
          )}
          {hoveredStdDev ? (
            <span
              className={`font-mono font-semibold ${
                hoveredStdDev.kind === 'STDDEV_EXPANSION_3SIG' ? 'text-fuchsia-300' : 'text-sky-300'
              }`}
            >
              {hoveredStdDev.zScore >= 0 ? '+' : ''}
              {hoveredStdDev.zScore.toFixed(1)}σ ({hoveredStdDev.returnPct >= 0 ? '+' : ''}
              {hoveredStdDev.returnPct.toFixed(2)}%)
              {hoveredStdDev.isProvisional ? '*' : ''}
            </span>
          ) : (
            hoveredZScore !== null && (
              <span className="text-slate-500 font-mono">
                Z {hoveredZScore >= 0 ? '+' : ''}
                {hoveredZScore.toFixed(1)}σ
              </span>
            )
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {[60, 90, 140, 220].map((bars) => (
            <button
              key={bars}
              type="button"
              onClick={() => setVisibleBars(bars)}
              className={`px-2 py-1 text-[11px] rounded border transition-colors cursor-pointer whitespace-nowrap ${
                visibleBars === bars
                  ? 'bg-teal-500/15 border-teal-500/50 text-teal-300'
                  : 'bg-[#101A30] border-[#1E2E4A] text-slate-400 hover:text-slate-200'
              }`}
            >
              {bars}B
            </button>
          ))}
          {hasLiveSource && (
            <button
              type="button"
              onClick={() => setShowLive((v) => !v)}
              className={`px-2 py-1 text-[11px] rounded border cursor-pointer whitespace-nowrap ${
                showLive
                  ? 'bg-[#15223D] border-emerald-500/40 text-emerald-300'
                  : 'bg-[#101A30] border-[#1E2E4A] text-slate-400'
              }`}
            >
              LIVE
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowEmas((v) => !v)}
            className={`px-2 py-1 text-[11px] rounded border cursor-pointer whitespace-nowrap ${
              showEmas ? 'bg-[#15223D] border-teal-500/40 text-teal-300' : 'bg-[#101A30] border-[#1E2E4A] text-slate-400'
            }`}
          >
            EMA
          </button>
          <button
            type="button"
            onClick={() => setShowBb((v) => !v)}
            className={`px-2 py-1 text-[11px] rounded border cursor-pointer whitespace-nowrap ${
              showBb ? 'bg-[#15223D] border-sky-500/40 text-sky-300' : 'bg-[#101A30] border-[#1E2E4A] text-slate-400'
            }`}
          >
            BB
          </button>
          <button
            type="button"
            onClick={() => setShowFvg((v) => !v)}
            className={`px-2 py-1 text-[11px] rounded border cursor-pointer whitespace-nowrap ${
              showFvg ? 'bg-[#15223D] border-amber-500/40 text-amber-300' : 'bg-[#101A30] border-[#1E2E4A] text-slate-400'
            }`}
          >
            FVG
          </button>
          <button
            type="button"
            onClick={() => setShowVolMarkers((v) => !v)}
            title="Toggle automated volatility threshold bands & markers (ATR)"
            className={`px-2 py-1 text-[11px] rounded border cursor-pointer whitespace-nowrap ${
              showVolMarkers ? 'bg-[#15223D] border-rose-500/40 text-rose-300' : 'bg-[#101A30] border-[#1E2E4A] text-slate-400'
            }`}
          >
            VOLX
          </button>
          <button
            type="button"
            onClick={() => setShowVolSpikes((v) => !v)}
            title="Toggle automated volume spike indicators & 2× average threshold"
            className={`px-2 py-1 text-[11px] rounded border cursor-pointer whitespace-nowrap ${
              showVolSpikes ? 'bg-[#15223D] border-purple-500/40 text-purple-300' : 'bg-[#101A30] border-[#1E2E4A] text-slate-400'
            }`}
          >
            VSPK
          </button>
          <button
            type="button"
            onClick={() => setShowStdDev((v) => !v)}
            title="Toggle automated ±2σ / ±3σ return standard deviation expansion markers"
            className={`px-2 py-1 text-[11px] rounded border cursor-pointer whitespace-nowrap ${
              showStdDev ? 'bg-[#15223D] border-fuchsia-500/40 text-fuchsia-300' : 'bg-[#101A30] border-[#1E2E4A] text-slate-400'
            }`}
          >
            ±σ
          </button>
        </div>
      </div>

      <div className="w-full overflow-x-auto">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="w-full h-auto min-w-[640px] select-none"
          onMouseMove={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const svgY = ((e.clientY - rect.top) / Math.max(rect.height, 1)) * height;
            setHoverPriceY(svgY);
          }}
          onMouseLeave={() => {
            setHoverIdx(null);
            setHoverPriceY(null);
          }}
        >
          {/* Horizontal grid & price axis */}
          {priceTicks.map((tick, idx) => {
            const y = yForPrice(tick);
            return (
              <g key={idx}>
                <line x1={padLeft} x2={width - padRight} y1={y} y2={y} stroke="#16233D" strokeWidth={1} />
                <text
                  x={width - padRight + 6}
                  y={y + 4}
                  fill="#94A3B8"
                  fontSize="10"
                  fontFamily="IBM Plex Mono, monospace"
                >
                  {formatPrice(tick)}
                </text>
              </g>
            );
          })}

          {/* Subtle highlight columns for Volatility Shock & ±3σ tail expansion candles */}
          {showVolMarkers &&
            sliceInfo.candles.map((c, idx) => {
              const marker = eventMarkers.byIndexVolatility.get(sliceInfo.start + idx);
              if (!marker || marker.kind !== 'VOL_SHOCK') return null;
              return (
                <rect
                  key={`vshock-bg-${c.openTime}`}
                  x={xFor(idx) - stepX / 2}
                  y={padTop}
                  width={stepX}
                  height={volBottomY - padTop}
                  fill="rgba(244,63,94,0.065)"
                />
              );
            })}
          {showStdDev &&
            sliceInfo.candles.map((c, idx) => {
              const sd = eventMarkers.byIndexStdDev.get(sliceInfo.start + idx);
              if (!sd || sd.kind !== 'STDDEV_EXPANSION_3SIG') return null;
              return (
                <rect
                  key={`sd3-bg-${c.openTime}`}
                  x={xFor(idx) - stepX / 2}
                  y={padTop}
                  width={stepX}
                  height={volBottomY - padTop}
                  fill="rgba(217,70,239,0.075)"
                />
              );
            })}

          {/* Separator between closed verified candles and forming live candle */}
          {sliceInfo.hasFormingBar && sliceInfo.closedCount > 0 && (
            <line
              x1={xFor(sliceInfo.closedCount - 1) + stepX / 2}
              x2={xFor(sliceInfo.closedCount - 1) + stepX / 2}
              y1={padTop}
              y2={volBottomY}
              stroke="rgba(245,158,11,0.3)"
              strokeDasharray="2 3"
              strokeWidth={1}
            />
          )}

          {/* Automated Volatility Threshold Envelope (±1.8× ATR from latest closed close) */}
          {showVolMarkers &&
            eventMarkers.upperVolThresholdPrice !== null &&
            eventMarkers.lowerVolThresholdPrice !== null && (
              <g>
                {eventMarkers.upperVolThresholdPrice <= maxPrice &&
                  eventMarkers.upperVolThresholdPrice >= minPrice && (
                    <>
                      <line
                        x1={padLeft}
                        x2={width - padRight}
                        y1={yForPrice(eventMarkers.upperVolThresholdPrice)}
                        y2={yForPrice(eventMarkers.upperVolThresholdPrice)}
                        stroke="rgba(251,191,36,0.45)"
                        strokeDasharray="2 4"
                        strokeWidth={0.9}
                      />
                      <text
                        x={width - padRight - 4}
                        y={yForPrice(eventMarkers.upperVolThresholdPrice) - 3}
                        textAnchor="end"
                        fill="rgba(251,191,36,0.8)"
                        fontSize="8.5"
                        fontFamily="IBM Plex Mono, monospace"
                      >
                        +{eventMarkers.volatilityThresholdMultiplier}×ATR {formatPrice(eventMarkers.upperVolThresholdPrice)}
                      </text>
                    </>
                  )}
                {eventMarkers.lowerVolThresholdPrice >= minPrice &&
                  eventMarkers.lowerVolThresholdPrice <= maxPrice && (
                    <>
                      <line
                        x1={padLeft}
                        x2={width - padRight}
                        y1={yForPrice(eventMarkers.lowerVolThresholdPrice)}
                        y2={yForPrice(eventMarkers.lowerVolThresholdPrice)}
                        stroke="rgba(251,191,36,0.45)"
                        strokeDasharray="2 4"
                        strokeWidth={0.9}
                      />
                      <text
                        x={width - padRight - 4}
                        y={yForPrice(eventMarkers.lowerVolThresholdPrice) + 9}
                        textAnchor="end"
                        fill="rgba(251,191,36,0.8)"
                        fontSize="8.5"
                        fontFamily="IBM Plex Mono, monospace"
                      >
                        −{eventMarkers.volatilityThresholdMultiplier}×ATR {formatPrice(eventMarkers.lowerVolThresholdPrice)}
                      </text>
                    </>
                  )}
              </g>
            )}

          {/* Automated ±2σ Return Standard Deviation Threshold Lines */}
          {showStdDev &&
            eventMarkers.upper2SigmaPrice !== null &&
            eventMarkers.lower2SigmaPrice !== null && (
              <g>
                {eventMarkers.upper2SigmaPrice <= maxPrice &&
                  eventMarkers.upper2SigmaPrice >= minPrice && (
                    <>
                      <line
                        x1={padLeft}
                        x2={width - padRight}
                        y1={yForPrice(eventMarkers.upper2SigmaPrice)}
                        y2={yForPrice(eventMarkers.upper2SigmaPrice)}
                        stroke="rgba(56,189,248,0.48)"
                        strokeDasharray="4 3"
                        strokeWidth={0.9}
                      />
                      <text
                        x={padLeft + 4}
                        y={yForPrice(eventMarkers.upper2SigmaPrice) - 3}
                        fill="rgba(125,211,252,0.85)"
                        fontSize="8.5"
                        fontFamily="IBM Plex Mono, monospace"
                      >
                        +{eventMarkers.stdDev2SigMultiplier}σ {formatPrice(eventMarkers.upper2SigmaPrice)}
                      </text>
                    </>
                  )}
                {eventMarkers.lower2SigmaPrice >= minPrice &&
                  eventMarkers.lower2SigmaPrice <= maxPrice && (
                    <>
                      <line
                        x1={padLeft}
                        x2={width - padRight}
                        y1={yForPrice(eventMarkers.lower2SigmaPrice)}
                        y2={yForPrice(eventMarkers.lower2SigmaPrice)}
                        stroke="rgba(56,189,248,0.48)"
                        strokeDasharray="4 3"
                        strokeWidth={0.9}
                      />
                      <text
                        x={padLeft + 4}
                        y={yForPrice(eventMarkers.lower2SigmaPrice) + 9}
                        fill="rgba(125,211,252,0.85)"
                        fontSize="8.5"
                        fontFamily="IBM Plex Mono, monospace"
                      >
                        −{eventMarkers.stdDev2SigMultiplier}σ {formatPrice(eventMarkers.lower2SigmaPrice)}
                      </text>
                    </>
                  )}
              </g>
            )}

          {/* Fair Value Gap overlays */}
          {showFvg &&
            fvgs.map((fvg) => {
              const localIdx = fvg.createdIndex - sliceInfo.start;
              if (localIdx < 0 || localIdx >= sliceInfo.closedCount) return null;
              const x1 = xFor(localIdx);
              const x2 = width - padRight;
              const yTop = yForPrice(fvg.high);
              const yBot = yForPrice(fvg.low);
              const fill =
                fvg.direction === 'BULLISH'
                  ? fvg.mitigated
                    ? 'rgba(34,197,94,0.05)'
                    : 'rgba(34,197,94,0.14)'
                  : fvg.mitigated
                    ? 'rgba(239,68,68,0.05)'
                    : 'rgba(239,68,68,0.14)';
              return (
                <rect
                  key={fvg.id}
                  x={x1}
                  y={Math.min(yTop, yBot)}
                  width={Math.max(4, x2 - x1)}
                  height={Math.max(2, Math.abs(yBot - yTop))}
                  fill={fill}
                  stroke={fvg.direction === 'BULLISH' ? 'rgba(34,197,94,0.35)' : 'rgba(239,68,68,0.35)'}
                  strokeWidth={0.75}
                />
              );
            })}

          {/* Setup Reference Lines (Entry / Stop / Target) */}
          {setup && setup.validGeometry && (
            <g>
              {setup.targetReference !== null && (
                <>
                  <line
                    x1={padLeft}
                    x2={width - padRight}
                    y1={yForPrice(setup.targetReference)}
                    y2={yForPrice(setup.targetReference)}
                    stroke="#22C55E"
                    strokeDasharray="4 3"
                    strokeWidth={1}
                  />
                  <text
                    x={padLeft + 4}
                    y={yForPrice(setup.targetReference) - 4}
                    fill="#4ADE80"
                    fontSize="10"
                    fontFamily="IBM Plex Mono, monospace"
                  >
                    TP Ref {formatPrice(setup.targetReference)}
                  </text>
                </>
              )}
              {setup.referenceEntry !== null && (
                <>
                  <line
                    x1={padLeft}
                    x2={width - padRight}
                    y1={yForPrice(setup.referenceEntry)}
                    y2={yForPrice(setup.referenceEntry)}
                    stroke="#14B8A6"
                    strokeDasharray="3 3"
                    strokeWidth={1}
                  />
                  <text
                    x={padLeft + 4}
                    y={yForPrice(setup.referenceEntry) - 4}
                    fill="#2DD4BF"
                    fontSize="10"
                    fontFamily="IBM Plex Mono, monospace"
                  >
                    Entry Ref {formatPrice(setup.referenceEntry)}
                  </text>
                </>
              )}
              {setup.stopLossReference !== null && (
                <>
                  <line
                    x1={padLeft}
                    x2={width - padRight}
                    y1={yForPrice(setup.stopLossReference)}
                    y2={yForPrice(setup.stopLossReference)}
                    stroke="#EF4444"
                    strokeDasharray="4 3"
                    strokeWidth={1}
                  />
                  <text
                    x={padLeft + 4}
                    y={yForPrice(setup.stopLossReference) - 4}
                    fill="#F87171"
                    fontSize="10"
                    fontFamily="IBM Plex Mono, monospace"
                  >
                    SL Ref {formatPrice(setup.stopLossReference)}
                  </text>
                </>
              )}
            </g>
          )}

          {/* Bollinger Bands */}
          {showBb && sliceInfo.series.length > 0 && (
            <g fill="none">
              <polyline points={buildPolyline((p) => p.bbUpper)} stroke="rgba(56,189,248,0.55)" strokeWidth={1} />
              <polyline points={buildPolyline((p) => p.bbMiddle)} stroke="rgba(148,163,184,0.4)" strokeWidth={1} strokeDasharray="3 3" />
              <polyline points={buildPolyline((p) => p.bbLower)} stroke="rgba(56,189,248,0.55)" strokeWidth={1} />
            </g>
          )}

          {/* EMA Lines */}
          {showEmas && sliceInfo.series.length > 0 && (
            <g fill="none">
              <polyline points={buildPolyline((p) => p.ema20)} stroke="#2DD4BF" strokeWidth={1.3} />
              <polyline points={buildPolyline((p) => p.ema50)} stroke="#F59E0B" strokeWidth={1.3} />
              <polyline points={buildPolyline((p) => p.ema200)} stroke="#818CF8" strokeWidth={1.4} />
            </g>
          )}

          {/* Volume 2× Average Spike Threshold Line */}
          {showVolSpikes &&
            eventMarkers.volumeSpikeThreshold !== null &&
            eventMarkers.volumeSpikeThreshold <= maxVol && (
              <g>
                <line
                  x1={padLeft}
                  x2={width - padRight}
                  y1={yForVol(eventMarkers.volumeSpikeThreshold)}
                  y2={yForVol(eventMarkers.volumeSpikeThreshold)}
                  stroke="rgba(192,132,252,0.55)"
                  strokeDasharray="3 3"
                  strokeWidth={0.9}
                />
                <text
                  x={width - padRight + 6}
                  y={yForVol(eventMarkers.volumeSpikeThreshold) + 3}
                  fill="#C084FC"
                  fontSize="8.5"
                  fontFamily="IBM Plex Mono, monospace"
                >
                  {eventMarkers.volumeHighMultiplier}×Vol
                </text>
              </g>
            )}

          {/* Candles + Volume bars + Spike Indicators */}
          {sliceInfo.candles.map((c, idx) => {
            const x = xFor(idx);
            const bull = c.close >= c.open;
            const isForming = !c.isClosed;
            const color = bull ? '#22C55E' : '#EF4444';
            const yHigh = yForPrice(c.high);
            const yLow = yForPrice(c.low);
            const yOpen = yForPrice(c.open);
            const yClose = yForPrice(c.close);
            const bodyTop = Math.min(yOpen, yClose);
            const bodyH = Math.max(1.5, Math.abs(yClose - yOpen));
            const volY = yForVol(c.volume);
            const volH = volBottomY - volY;
            const spike = showVolSpikes ? eventMarkers.byIndexVolume.get(sliceInfo.start + idx) : undefined;
            const volFill = spike
              ? spike.kind === 'VOL_SPIKE_EXTREME'
                ? isForming
                  ? 'rgba(192,132,252,0.5)'
                  : 'rgba(192,132,252,0.85)'
                : isForming
                  ? 'rgba(245,158,11,0.5)'
                  : 'rgba(245,158,11,0.85)'
              : isForming
                ? bull
                  ? 'rgba(34,197,94,0.22)'
                  : 'rgba(239,68,68,0.22)'
                : bull
                  ? 'rgba(34,197,94,0.35)'
                  : 'rgba(239,68,68,0.35)';

            return (
              <g key={`${c.openTime}-${isForming ? 'f' : 'c'}`} onMouseEnter={() => setHoverIdx(idx)}>
                {/* Invisible hit column */}
                <rect x={x - stepX / 2} y={padTop} width={stepX} height={height - padTop - axisBottomHeight} fill="transparent" />
                {/* Wick */}
                <line
                  x1={x}
                  x2={x}
                  y1={yHigh}
                  y2={yLow}
                  stroke={color}
                  strokeWidth={isForming ? 1.2 : 1.1}
                  strokeDasharray={isForming ? '2 2' : undefined}
                />
                {/* Body */}
                <rect
                  x={x - candleW / 2}
                  y={bodyTop}
                  width={candleW}
                  height={bodyH}
                  fill={isForming ? (bull ? 'rgba(34,197,94,0.35)' : 'rgba(239,68,68,0.35)') : color}
                  stroke={isForming ? color : undefined}
                  strokeWidth={isForming ? 1 : undefined}
                  strokeDasharray={isForming ? '2 1' : undefined}
                />
                {/* Volume */}
                <rect
                  x={x - candleW / 2}
                  y={volY}
                  width={candleW}
                  height={Math.max(1, volH)}
                  fill={volFill}
                  stroke={
                    spike
                      ? spike.kind === 'VOL_SPIKE_EXTREME'
                        ? '#E879F9'
                        : '#FBBF24'
                      : isForming
                        ? 'rgba(245,158,11,0.5)'
                        : undefined
                  }
                  strokeWidth={spike || isForming ? 0.7 : undefined}
                />
                {/* Volume Spike Upward Caret */}
                {spike && (
                  <polygon
                    points={`${x},${Math.max(volTopY - 8, volY - 7)} ${x - 3},${Math.max(volTopY - 3, volY - 2)} ${x + 3},${Math.max(volTopY - 3, volY - 2)}`}
                    fill={spike.kind === 'VOL_SPIKE_EXTREME' ? '#E879F9' : '#FBBF24'}
                  />
                )}
              </g>
            );
          })}

          {/* Automated Volatility Threshold Event Markers on Price Timeline */}
          {showVolMarkers &&
            sliceInfo.candles.map((c, idx) => {
              const marker = eventMarkers.byIndexVolatility.get(sliceInfo.start + idx);
              if (!marker) return null;
              const x = xFor(idx);
              if (marker.kind === 'VOL_SQUEEZE') {
                const cy = Math.min(plotBottomY - 4, yForPrice(c.low) + 8);
                return (
                  <g key={`volm-${c.openTime}`} onMouseEnter={() => setHoverIdx(idx)}>
                    <title>{`Volatility Squeeze (${marker.atrPct.toFixed(2)}% ATR)`}</title>
                    <circle cx={x} cy={cy} r={2.8} fill="#38BDF8" stroke="#082F49" strokeWidth={0.8} />
                  </g>
                );
              }
              const isShock = marker.kind === 'VOL_SHOCK';
              const cy = Math.max(padTop + 5, yForPrice(c.high) - 8);
              const size = isShock ? 4 : 3.1;
              return (
                <g key={`volm-${c.openTime}`} onMouseEnter={() => setHoverIdx(idx)}>
                  <title>
                    {`${isShock ? 'Volatility Shock' : 'Volatility Expansion'}: ${marker.trAtrRatio.toFixed(2)}× ATR${marker.isProvisional ? ' (Provisional Forming Bar)' : ''}`}
                  </title>
                  <polygon
                    points={`${x},${cy - size} ${x + size},${cy} ${x},${cy + size} ${x - size},${cy}`}
                    fill={marker.isProvisional ? 'none' : isShock ? '#FB7185' : '#FBBF24'}
                    stroke={isShock ? '#FB7185' : '#FBBF24'}
                    strokeWidth={1.1}
                  />
                </g>
              );
            })}

          {/* Automated Standard Deviation (±2σ / ±3σ) Expansion Markers */}
          {showStdDev &&
            sliceInfo.candles.map((c, idx) => {
              const sd = eventMarkers.byIndexStdDev.get(sliceInfo.start + idx);
              if (!sd) return null;
              const x = xFor(idx);
              const hasAtrAbove =
                showVolMarkers &&
                Boolean(
                  eventMarkers.byIndexVolatility.get(sliceInfo.start + idx) &&
                    eventMarkers.byIndexVolatility.get(sliceInfo.start + idx)?.kind !== 'VOL_SQUEEZE'
                );
              const hasSqzBelow =
                showVolMarkers &&
                eventMarkers.byIndexVolatility.get(sliceInfo.start + idx)?.kind === 'VOL_SQUEEZE';
              const is3Sig = sd.kind === 'STDDEV_EXPANSION_3SIG';
              const stroke = is3Sig ? '#E879F9' : '#38BDF8';
              const fill = sd.isProvisional ? 'none' : stroke;
              const tip = `${is3Sig ? 'Extreme ±3σ' : 'Abnormal ±2σ'} Expansion: ${sd.zScore >= 0 ? '+' : ''}${sd.zScore.toFixed(2)}σ (${sd.returnPct >= 0 ? '+' : ''}${sd.returnPct.toFixed(2)}%, baseline σ=${sd.baselineStdDevPct.toFixed(2)}%)${sd.isProvisional ? ' [Provisional]' : ''}`;

              if (sd.direction === 'UP') {
                const baseY = Math.max(padTop + 6, yForPrice(c.high) - (hasAtrAbove ? 19 : 9));
                return (
                  <g key={`sdm-${c.openTime}`} onMouseEnter={() => setHoverIdx(idx)}>
                    <title>{tip}</title>
                    {is3Sig && (
                      <circle cx={x} cy={baseY} r={6} fill="none" stroke="rgba(232,121,249,0.55)" strokeWidth={1} />
                    )}
                    <polygon
                      points={`${x},${baseY - 4} ${x - 3.6},${baseY + 2.6} ${x + 3.6},${baseY + 2.6}`}
                      fill={fill}
                      stroke={stroke}
                      strokeWidth={1.1}
                    />
                  </g>
                );
              }
              const baseY = Math.min(plotBottomY - 6, yForPrice(c.low) + (hasSqzBelow ? 18 : 10));
              return (
                <g key={`sdm-${c.openTime}`} onMouseEnter={() => setHoverIdx(idx)}>
                  <title>{tip}</title>
                  {is3Sig && (
                    <circle cx={x} cy={baseY} r={6} fill="none" stroke="rgba(232,121,249,0.55)" strokeWidth={1} />
                  )}
                  <polygon
                    points={`${x},${baseY + 4} ${x - 3.6},${baseY - 2.6} ${x + 3.6},${baseY - 2.6}`}
                    fill={fill}
                    stroke={stroke}
                    strokeWidth={1.1}
                  />
                </g>
              );
            })}

          {/* Swing High / Swing Low markers */}
          {swings.map((sp) => {
            const localIdx = sp.index - sliceInfo.start;
            if (localIdx < 0 || localIdx >= sliceInfo.closedCount) return null;
            const x = xFor(localIdx);
            const y = yForPrice(sp.price) + (sp.type === 'HIGH' ? -8 : 13);
            return (
              <text
                key={`${sp.type}-${sp.index}`}
                x={x}
                y={y}
                textAnchor="middle"
                fill={sp.type === 'HIGH' ? '#FBBF24' : '#38BDF8'}
                fontSize="9"
                fontFamily="IBM Plex Mono, monospace"
              >
                {sp.label === 'INITIAL' ? (sp.type === 'HIGH' ? 'SH' : 'SL') : sp.label}
              </text>
            );
          })}

          {/* Live Price Horizontal Line & Right-Axis Pill */}
          {showLivePriceLine && liveCheck.livePrice !== null && (
            <g>
              <line
                x1={padLeft}
                x2={width - padRight}
                y1={yForPrice(liveCheck.livePrice)}
                y2={yForPrice(liveCheck.livePrice)}
                stroke={liveLineColor}
                strokeDasharray="3 2"
                strokeWidth={1.1}
              />
              <rect
                x={width - padRight + 2}
                y={yForPrice(liveCheck.livePrice) - 9}
                width={padRight - 5}
                height={18}
                rx={3}
                fill={liveLineColor}
              />
              <text
                x={width - padRight + 6}
                y={yForPrice(liveCheck.livePrice) + 4}
                fill="#041016"
                fontSize="10"
                fontWeight="700"
                fontFamily="IBM Plex Mono, monospace"
              >
                {formatPrice(liveCheck.livePrice)}
              </text>
            </g>
          )}

          {/* Hover vertical + horizontal crosshair */}
          {hoverIdx !== null && (
            <line
              x1={xFor(hoverIdx)}
              x2={xFor(hoverIdx)}
              y1={padTop}
              y2={volBottomY}
              stroke="rgba(148,163,184,0.35)"
              strokeDasharray="3 3"
              strokeWidth={1}
            />
          )}
          {hoverCrosshairPrice !== null && hoverPriceY !== null && (
            <g>
              <line
                x1={padLeft}
                x2={width - padRight}
                y1={hoverPriceY}
                y2={hoverPriceY}
                stroke="rgba(148,163,184,0.28)"
                strokeDasharray="3 3"
                strokeWidth={1}
              />
              <rect
                x={width - padRight + 2}
                y={hoverPriceY - 8}
                width={padRight - 5}
                height={16}
                rx={2}
                fill="#1E293B"
                stroke="#475569"
                strokeWidth={0.75}
              />
              <text
                x={width - padRight + 6}
                y={hoverPriceY + 3.5}
                fill="#E2E8F0"
                fontSize="9.5"
                fontFamily="IBM Plex Mono, monospace"
              >
                {formatPrice(hoverCrosshairPrice)}
              </text>
            </g>
          )}

          {/* X-axis time labels */}
          {timeTickIndices.map((idx) => {
            const candle = sliceInfo.candles[idx];
            if (!candle) return null;
            return (
              <text
                key={`t-${idx}`}
                x={xFor(idx)}
                y={height - 5}
                textAnchor="middle"
                fill="#64748B"
                fontSize="9.5"
                fontFamily="IBM Plex Mono, monospace"
              >
                {formatAxisTime(candle.openTime, timeframe, timezone)}
                {!candle.isClosed ? '*' : ''}
              </text>
            );
          })}
        </svg>
      </div>

      {/* Clear separation & automated marker legend footer */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-500 pt-0.5">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span>
            Closed verified: <strong className="text-slate-300 font-mono">{candles.length}</strong>
            {sliceInfo.hasFormingBar ? ' · Dashed bar = forming preview' : ''}
          </span>
          {showVolMarkers && (
            <span className="font-mono tabular text-slate-400">
              <span className="text-rose-300">◆ {visibleMarkerStats.shocks} Shock</span>
              {' · '}
              <span className="text-amber-300">◆ {visibleMarkerStats.expansions} Exp</span>
              {' · '}
              <span className="text-sky-300">● {visibleMarkerStats.squeezes} Sqz</span>
              {eventMarkers.currentAtrPct !== null ? ` (ATR ${eventMarkers.currentAtrPct.toFixed(2)}%)` : ''}
            </span>
          )}
          {showVolSpikes && (
            <span className="font-mono tabular text-slate-400">
              <span className="text-amber-300">▲ {visibleMarkerStats.highSpikes} 2×Vol</span>
              {' · '}
              <span className="text-purple-300">▲ {visibleMarkerStats.extremeSpikes} 3×Vol</span>
              {eventMarkers.volumeSpikeThreshold !== null
                ? ` (Thr ${eventMarkers.volumeSpikeThreshold.toLocaleString('en-US', { maximumFractionDigits: 1 })})`
                : ''}
            </span>
          )}
          {showStdDev && (
            <span className="font-mono tabular text-slate-400">
              <span className="text-fuchsia-300">◎ {visibleMarkerStats.sd3} 3σ</span>
              {' · '}
              <span className="text-sky-300">△ {visibleMarkerStats.sd2} 2σ</span>
              {eventMarkers.currentReturnStdDevPct !== null
                ? ` (σ ${eventMarkers.currentReturnStdDevPct.toFixed(2)}%)`
                : ''}
            </span>
          )}
        </div>
        {lastClosedCandle && (
          <span className="font-mono tabular">
            Last closed: {formatPrice(lastClosedCandle.close)} @ {formatTimestamp(lastClosedCandle.closeTime, timezone)}
          </span>
        )}
      </div>
    </div>
  );
};

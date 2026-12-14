import React, { useMemo, useState } from 'react';
import type {
  FairValueGap,
  IndicatorSeriesPoint,
  OhlcvCandle,
  ResearchSetupResult,
  SwingPoint,
} from '../types/market.ts';
import { formatPrice, formatTimestamp } from '../utils/format.ts';

interface CandlestickChartProps {
  candles: OhlcvCandle[];
  series?: IndicatorSeriesPoint[];
  swings?: SwingPoint[];
  fvgs?: FairValueGap[];
  setup?: ResearchSetupResult | null;
  timezone?: string;
  height?: number;
}

export const CandlestickChart: React.FC<CandlestickChartProps> = ({
  candles,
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
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const sliceInfo = useMemo(() => {
    const start = Math.max(0, candles.length - visibleBars);
    const slicedCandles = candles.slice(start);
    const slicedSeries = series.length === candles.length ? series.slice(start) : [];
    return { start, candles: slicedCandles, series: slicedSeries };
  }, [candles, series, visibleBars]);

  const width = 960;
  const padLeft = 14;
  const padRight = 76;
  const padTop = 18;
  const volumeHeight = 64;
  const chartHeight = height - padTop - volumeHeight - 28;
  const plotW = width - padLeft - padRight;

  const { minPrice, maxPrice, maxVol } = useMemo(() => {
    let minP = Infinity;
    let maxP = -Infinity;
    let maxV = 0;

    for (const c of sliceInfo.candles) {
      if (c.low < minP) minP = c.low;
      if (c.high > maxP) maxP = c.high;
      if (c.volume > maxV) maxV = c.volume;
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
  }, [sliceInfo.candles, setup]);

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
  const yForVol = (v: number) =>
    padTop + chartHeight + 12 + volumeHeight - (v / maxVol) * volumeHeight;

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

  const hoveredCandle = hoverIdx !== null ? sliceInfo.candles[hoverIdx] : sliceInfo.candles[count - 1];
  const hoveredSeries = hoverIdx !== null && sliceInfo.series[hoverIdx] ? sliceInfo.series[hoverIdx] : sliceInfo.series[count - 1];

  return (
    <div className="bg-[#0B1222] border border-[#1E2E4A] rounded p-3">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 mb-2 border-b border-[#1A2844] text-xs">
        <div className="flex flex-wrap items-center gap-3 text-slate-300 tabular">
          <span className="text-slate-400">{formatTimestamp(hoveredCandle.openTime, timezone)}</span>
          <span>O {formatPrice(hoveredCandle.open)}</span>
          <span>H {formatPrice(hoveredCandle.high)}</span>
          <span>L {formatPrice(hoveredCandle.low)}</span>
          <span className={hoveredCandle.close >= hoveredCandle.open ? 'text-emerald-400' : 'text-rose-400'}>
            C {formatPrice(hoveredCandle.close)}
          </span>
          <span className="text-slate-400">Vol {hoveredCandle.volume.toLocaleString('en-US', { maximumFractionDigits: 2 })}</span>
          {hoveredSeries?.ema20 !== null && hoveredSeries?.ema20 !== undefined && (
            <span className="text-teal-400">EMA20 {formatPrice(hoveredSeries.ema20)}</span>
          )}
          {hoveredSeries?.ema50 !== null && hoveredSeries?.ema50 !== undefined && (
            <span className="text-amber-400">EMA50 {formatPrice(hoveredSeries.ema50)}</span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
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
        </div>
      </div>

      <div className="w-full overflow-x-auto">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="w-full h-auto min-w-[640px] select-none"
          onMouseLeave={() => setHoverIdx(null)}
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

          {/* Fair Value Gap overlays */}
          {showFvg &&
            fvgs.map((fvg) => {
              const localIdx = fvg.createdIndex - sliceInfo.start;
              if (localIdx < 0 || localIdx >= count) return null;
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

          {/* Candles + Volume bars */}
          {sliceInfo.candles.map((c, idx) => {
            const x = xFor(idx);
            const bull = c.close >= c.open;
            const color = bull ? '#22C55E' : '#EF4444';
            const yHigh = yForPrice(c.high);
            const yLow = yForPrice(c.low);
            const yOpen = yForPrice(c.open);
            const yClose = yForPrice(c.close);
            const bodyTop = Math.min(yOpen, yClose);
            const bodyH = Math.max(1.5, Math.abs(yClose - yOpen));
            const volY = yForVol(c.volume);
            const volH = padTop + chartHeight + 12 + volumeHeight - volY;

            return (
              <g key={c.openTime} onMouseEnter={() => setHoverIdx(idx)}>
                {/* Invisible hit column */}
                <rect x={x - stepX / 2} y={padTop} width={stepX} height={height - padTop - 16} fill="transparent" />
                {/* Wick */}
                <line x1={x} x2={x} y1={yHigh} y2={yLow} stroke={color} strokeWidth={1.1} />
                {/* Body */}
                <rect x={x - candleW / 2} y={bodyTop} width={candleW} height={bodyH} fill={color} />
                {/* Volume */}
                <rect
                  x={x - candleW / 2}
                  y={volY}
                  width={candleW}
                  height={Math.max(1, volH)}
                  fill={bull ? 'rgba(34,197,94,0.35)' : 'rgba(239,68,68,0.35)'}
                />
              </g>
            );
          })}

          {/* Swing High / Swing Low markers */}
          {swings.map((sp) => {
            const localIdx = sp.index - sliceInfo.start;
            if (localIdx < 0 || localIdx >= count) return null;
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

          {/* Hover vertical crosshair */}
          {hoverIdx !== null && (
            <line
              x1={xFor(hoverIdx)}
              x2={xFor(hoverIdx)}
              y1={padTop}
              y2={padTop + chartHeight + 12 + volumeHeight}
              stroke="rgba(148,163,184,0.35)"
              strokeDasharray="3 3"
              strokeWidth={1}
            />
          )}
        </svg>
      </div>
    </div>
  );
};

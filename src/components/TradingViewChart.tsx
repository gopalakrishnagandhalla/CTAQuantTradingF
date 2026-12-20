import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AreaSeries,
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  LineStyle,
  createChart,
  createSeriesMarkers,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type SeriesMarker,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import { Maximize2, Minimize2, RotateCcw } from 'lucide-react';
import type {
  ExchangeId,
  FairValueGap,
  MarketStructureResult,
  OhlcvCandle,
  PublishedResearchSignal,
  StreamTickerTick,
  Timeframe,
} from '../types/market.ts';
import { formatPrice, formatTimestamp } from '../utils/format.ts';
import { formatCountdown } from '../utils/liveCandleCheck.ts';
import {
  DEFAULT_CHART_PREFERENCES,
  applyLiveTickToCandles,
  checkSignalChartConsistency,
  computeBollingerBands,
  computeEmaSeries,
  computeMacdSeries,
  computeRsiSeries,
  computeVwapSeries,
  mergeAndNormalizeCandles,
  type ChartIndicatorPreferences,
} from '../utils/tradingChartMath.ts';

const PREFS_STORAGE_KEY = 'cta_quant_tv_chart_prefs_v1';

function loadPrefs(): ChartIndicatorPreferences {
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_CHART_PREFERENCES;
    const parsed = JSON.parse(raw) as Partial<ChartIndicatorPreferences>;
    return { ...DEFAULT_CHART_PREFERENCES, ...parsed };
  } catch {
    return DEFAULT_CHART_PREFERENCES;
  }
}

function savePrefs(prefs: ChartIndicatorPreferences): void {
  try {
    window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // ignore quota errors
  }
}

function toUtcSec(ms: number): UTCTimestamp {
  return Math.floor(ms / 1000) as UTCTimestamp;
}

interface TradingViewChartProps {
  candles: OhlcvCandle[];
  formingCandle?: OhlcvCandle | null;
  liveTick?: StreamTickerTick | null;
  exchange: ExchangeId;
  symbol: string;
  timeframe: Timeframe;
  wsConnectionState?: string;
  activeSignals?: PublishedResearchSignal[];
  structure?: MarketStructureResult | null;
  fvgs?: FairValueGap[];
  timezone?: string;
  height?: number;
  hasMoreHistory?: boolean;
  loadingMoreHistory?: boolean;
  onLoadMoreHistory?: (earliestOpenTimeMs: number) => void;
  onCandleClosed?: () => void;
  onSelectSignal?: (signal: PublishedResearchSignal) => void;
}

export const TradingViewChart: React.FC<TradingViewChartProps> = ({
  candles,
  formingCandle = null,
  liveTick = null,
  exchange,
  symbol,
  timeframe,
  wsConnectionState = 'disconnected',
  activeSignals = [],
  structure = null,
  fvgs = [],
  timezone = 'Asia/Kolkata',
  height = 460,
  hasMoreHistory = false,
  loadingMoreHistory = false,
  onLoadMoreHistory,
  onCandleClosed,
  onSelectSignal,
}) => {
  const [prefs, setPrefs] = useState<ChartIndicatorPreferences>(loadPrefs);
  const [fullscreen, setFullscreen] = useState(false);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [hoverInfo, setHoverInfo] = useState<{
    time: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
    isClosed: boolean;
  } | null>(null);

  const mainContainerRef = useRef<HTMLDivElement | null>(null);
  const rsiContainerRef = useRef<HTMLDivElement | null>(null);
  const macdContainerRef = useRef<HTMLDivElement | null>(null);

  const mainChartRef = useRef<IChartApi | null>(null);
  const rsiChartRef = useRef<IChartApi | null>(null);
  const macdChartRef = useRef<IChartApi | null>(null);

  const primarySeriesRef = useRef<ISeriesApi<'Candlestick' | 'Line' | 'Area'> | null>(null);
  const volumeSeriesRef = useRef<ISeriesApi<'Histogram'> | null>(null);
  const ema20Ref = useRef<ISeriesApi<'Line'> | null>(null);
  const ema50Ref = useRef<ISeriesApi<'Line'> | null>(null);
  const ema200Ref = useRef<ISeriesApi<'Line'> | null>(null);
  const vwapRef = useRef<ISeriesApi<'Line'> | null>(null);
  const bbUpperRef = useRef<ISeriesApi<'Line'> | null>(null);
  const bbLowerRef = useRef<ISeriesApi<'Line'> | null>(null);
  const rsiSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const macdLineRef = useRef<ISeriesApi<'Line'> | null>(null);
  const macdSignalRef = useRef<ISeriesApi<'Line'> | null>(null);
  const macdHistRef = useRef<ISeriesApi<'Histogram'> | null>(null);
  const markersPluginRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const priceLinesRef = useRef<IPriceLine[]>([]);
  const lastPaginateTimeRef = useRef<number>(0);
  const notifiedBarCloseRef = useRef<string | null>(null);
  const mountedAtRef = useRef<number>(Date.now());

  // Persist user chart preferences
  useEffect(() => {
    savePrefs(prefs);
  }, [prefs]);

  // 1s ticker for countdown timer & feed freshness
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  // Merge authoritative closed candles + forming bar + live tick with dedupe & out-of-order protection
  const timeline = useMemo(() => {
    const merged = mergeAndNormalizeCandles(candles, formingCandle ? [formingCandle] : []);
    return applyLiveTickToCandles(merged, liveTick, timeframe);
  }, [candles, formingCandle, liveTick, timeframe]);

  const allBars = timeline.candles;
  const closedBars = useMemo(() => allBars.filter((b) => b.isClosed), [allBars]);
  const lastBar = allBars.length > 0 ? allBars[allBars.length - 1] : null;
  const livePrice = liveTick?.lastPrice ?? lastBar?.close ?? null;

  // Trigger parent candle-close refresh once per bar rollover
  useEffect(() => {
    if (!onCandleClosed || !lastBar) return;
    const rolloverAge = nowMs - lastBar.closeTime;
    if (rolloverAge < 2500 || rolloverAge > 120_000) return;
    if (lastBar.closeTime < mountedAtRef.current - 5000) return;
    const key = `${exchange}:${symbol}:${timeframe}:${lastBar.closeTime}`;
    if (notifiedBarCloseRef.current === key) return;
    notifiedBarCloseRef.current = key;
    onCandleClosed();
  }, [onCandleClosed, lastBar, nowMs, exchange, symbol, timeframe]);

  // Compute indicators strictly using shared pure math matching server/engines/indicators.ts
  const indicators = useMemo(() => {
    const closes = allBars.map((c) => c.close);
    return {
      ema20: computeEmaSeries(closes, 20),
      ema50: computeEmaSeries(closes, 50),
      ema200: computeEmaSeries(closes, 200),
      vwap: computeVwapSeries(allBars),
      bb: computeBollingerBands(closes, 20, 2),
      rsi: computeRsiSeries(closes, 14),
      macd: computeMacdSeries(closes, 12, 26, 9),
    };
  }, [allBars]);

  // Latest closed-bar values for compact header telemetry
  const latestClosedIdx = useMemo(() => {
    for (let i = allBars.length - 1; i >= 0; i -= 1) {
      if (allBars[i].isClosed) return i;
    }
    return allBars.length - 1;
  }, [allBars]);

  const latestClosedRsi = latestClosedIdx >= 0 ? indicators.rsi[latestClosedIdx] : null;
  const latestClosedMacd = latestClosedIdx >= 0 ? indicators.macd.histogram[latestClosedIdx] : null;

  // Consistency checks for all displayed signals (never mutating signal levels!)
  const signalChecks = useMemo(
    () =>
      activeSignals.map((sig) => ({
        signal: sig,
        consistency: checkSignalChartConsistency({
          signal: sig,
          chartExchange: exchange,
          chartSymbol: symbol,
          chartTimeframe: timeframe,
          livePrice,
        }),
      })),
    [activeSignals, exchange, symbol, timeframe, livePrice]
  );

  // Feed freshness status
  const tickAgeMs = liveTick ? Math.max(0, nowMs - Date.parse(liveTick.receivedAt)) : null;
  const isFeedStale = tickAgeMs !== null && tickAgeMs > 15_000;
  const barCountdownMs = lastBar ? Math.max(0, lastBar.closeTime - nowMs) : null;

  // Build / tear down main Lightweight Chart instance when chartType or height/fullscreen changes
  useEffect(() => {
    const container = mainContainerRef.current;
    if (!container) return;

    const chartHeight = fullscreen ? Math.max(460, window.innerHeight - (prefs.showRsi ? 160 : 0) - (prefs.showMacd ? 160 : 0) - 180) : height;

    const chart = createChart(container, {
      width: container.clientWidth,
      height: chartHeight,
      layout: {
        background: { type: ColorType.Solid, color: '#080E1A' },
        textColor: '#94A3B8',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
        fontSize: 11,
      },
      grid: {
        vertLines: { color: '#132038' },
        horzLines: { color: '#132038' },
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: { color: '#475569', width: 1, style: LineStyle.Dashed },
        horzLine: { color: '#475569', width: 1, style: LineStyle.Dashed },
      },
      rightPriceScale: {
        borderColor: '#1E2E4A',
        scaleMargins: { top: 0.08, bottom: prefs.showVolume ? 0.24 : 0.08 },
      },
      timeScale: {
        borderColor: '#1E2E4A',
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 6,
      },
      handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
      handleScale: { mouseWheel: true, pinch: true, axisPressedMouseMove: true },
    });

    mainChartRef.current = chart;

    // Primary price series
    if (prefs.chartType === 'candles') {
      const s = chart.addSeries(CandlestickSeries, {
        upColor: '#10B981',
        downColor: '#EF4444',
        borderUpColor: '#10B981',
        borderDownColor: '#EF4444',
        wickUpColor: '#10B981',
        wickDownColor: '#EF4444',
      });
      primarySeriesRef.current = s;
      markersPluginRef.current = createSeriesMarkers(s, []);
    } else if (prefs.chartType === 'area') {
      const s = chart.addSeries(AreaSeries, {
        lineColor: '#14B8A6',
        topColor: 'rgba(20, 184, 166, 0.28)',
        bottomColor: 'rgba(20, 184, 166, 0.01)',
        lineWidth: 2,
      });
      primarySeriesRef.current = s;
      markersPluginRef.current = createSeriesMarkers(s, []);
    } else {
      const s = chart.addSeries(LineSeries, {
        color: '#14B8A6',
        lineWidth: 2,
      });
      primarySeriesRef.current = s;
      markersPluginRef.current = createSeriesMarkers(s, []);
    }

    // Volume histogram on bottom overlay scale
    const vol = chart.addSeries(HistogramSeries, {
      priceFormat: { type: 'volume' },
      priceScaleId: 'volume',
      visible: prefs.showVolume,
    });
    chart.priceScale('volume').applyOptions({
      scaleMargins: { top: 0.8, bottom: 0 },
    });
    volumeSeriesRef.current = vol;

    ema20Ref.current = chart.addSeries(LineSeries, { color: '#38BDF8', lineWidth: 1, priceLineVisible: false, lastValueVisible: false, visible: prefs.showEma20 });
    ema50Ref.current = chart.addSeries(LineSeries, { color: '#F59E0B', lineWidth: 1, priceLineVisible: false, lastValueVisible: false, visible: prefs.showEma50 });
    ema200Ref.current = chart.addSeries(LineSeries, { color: '#A78BFA', lineWidth: 1, priceLineVisible: false, lastValueVisible: false, visible: prefs.showEma200 });
    vwapRef.current = chart.addSeries(LineSeries, { color: '#E2E8F0', lineWidth: 1, lineStyle: LineStyle.Dotted, priceLineVisible: false, lastValueVisible: false, visible: prefs.showVwap });
    bbUpperRef.current = chart.addSeries(LineSeries, { color: 'rgba(148, 163, 184, 0.55)', lineWidth: 1, lineStyle: LineStyle.Dashed, priceLineVisible: false, lastValueVisible: false, visible: prefs.showBb });
    bbLowerRef.current = chart.addSeries(LineSeries, { color: 'rgba(148, 163, 184, 0.55)', lineWidth: 1, lineStyle: LineStyle.Dashed, priceLineVisible: false, lastValueVisible: false, visible: prefs.showBb });

    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.contentRect.width > 0) {
          chart.applyOptions({ width: entry.contentRect.width });
        }
      }
    });
    ro.observe(container);

    return () => {
      ro.disconnect();
      priceLinesRef.current = [];
      markersPluginRef.current = null;
      chart.remove();
      mainChartRef.current = null;
      primarySeriesRef.current = null;
      volumeSeriesRef.current = null;
    };
  }, [prefs.chartType, prefs.showVolume, height, fullscreen, prefs.showRsi, prefs.showMacd]);

  // Toggle overlay visibility without tearing down chart
  useEffect(() => {
    ema20Ref.current?.applyOptions({ visible: prefs.showEma20 });
    ema50Ref.current?.applyOptions({ visible: prefs.showEma50 });
    ema200Ref.current?.applyOptions({ visible: prefs.showEma200 });
    vwapRef.current?.applyOptions({ visible: prefs.showVwap });
    bbUpperRef.current?.applyOptions({ visible: prefs.showBb });
    bbLowerRef.current?.applyOptions({ visible: prefs.showBb });
  }, [prefs.showEma20, prefs.showEma50, prefs.showEma200, prefs.showVwap, prefs.showBb]);

  // Build / tear down RSI sub-pane
  useEffect(() => {
    if (!prefs.showRsi || !rsiContainerRef.current) return;
    const container = rsiContainerRef.current;
    const chart = createChart(container, {
      width: container.clientWidth,
      height: 112,
      layout: {
        background: { type: ColorType.Solid, color: '#080E1A' },
        textColor: '#94A3B8',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
        fontSize: 10,
      },
      grid: { vertLines: { color: '#111C33' }, horzLines: { color: '#111C33' } },
      rightPriceScale: { borderColor: '#1E2E4A', scaleMargins: { top: 0.1, bottom: 0.1 } },
      timeScale: { borderColor: '#1E2E4A', visible: !prefs.showMacd, timeVisible: true },
      crosshair: { mode: CrosshairMode.Normal },
    });
    const series = chart.addSeries(LineSeries, { color: '#38BDF8', lineWidth: 1, priceLineVisible: false });
    // Strategy pullback threshold lines matching signalStrategy.ts (LONG < 45, SHORT > 55)
    series.createPriceLine({ price: 45, color: 'rgba(16, 185, 129, 0.55)', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: 'L<45' });
    series.createPriceLine({ price: 55, color: 'rgba(239, 68, 68, 0.55)', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: 'S>55' });
    rsiChartRef.current = chart;
    rsiSeriesRef.current = series;

    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.contentRect.width > 0) chart.applyOptions({ width: entry.contentRect.width });
      }
    });
    ro.observe(container);
    return () => {
      ro.disconnect();
      chart.remove();
      rsiChartRef.current = null;
      rsiSeriesRef.current = null;
    };
  }, [prefs.showRsi, prefs.showMacd]);

  // Build / tear down MACD sub-pane
  useEffect(() => {
    if (!prefs.showMacd || !macdContainerRef.current) return;
    const container = macdContainerRef.current;
    const chart = createChart(container, {
      width: container.clientWidth,
      height: 112,
      layout: {
        background: { type: ColorType.Solid, color: '#080E1A' },
        textColor: '#94A3B8',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
        fontSize: 10,
      },
      grid: { vertLines: { color: '#111C33' }, horzLines: { color: '#111C33' } },
      rightPriceScale: { borderColor: '#1E2E4A', scaleMargins: { top: 0.12, bottom: 0.12 } },
      timeScale: { borderColor: '#1E2E4A', visible: true, timeVisible: true },
      crosshair: { mode: CrosshairMode.Normal },
    });
    macdHistRef.current = chart.addSeries(HistogramSeries, { priceLineVisible: false, lastValueVisible: false });
    macdLineRef.current = chart.addSeries(LineSeries, { color: '#38BDF8', lineWidth: 1, priceLineVisible: false, lastValueVisible: false });
    macdSignalRef.current = chart.addSeries(LineSeries, { color: '#F59E0B', lineWidth: 1, priceLineVisible: false, lastValueVisible: false });
    macdChartRef.current = chart;

    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.contentRect.width > 0) chart.applyOptions({ width: entry.contentRect.width });
      }
    });
    ro.observe(container);
    return () => {
      ro.disconnect();
      chart.remove();
      macdChartRef.current = null;
      macdLineRef.current = null;
      macdSignalRef.current = null;
      macdHistRef.current = null;
    };
  }, [prefs.showMacd]);

  // Synchronize time scales & crosshair hover readout + left-scroll pagination
  useEffect(() => {
    const main = mainChartRef.current;
    if (!main) return;

    const barBySec = new Map<number, OhlcvCandle>();
    for (const b of allBars) {
      barBySec.set(Math.floor(b.openTime / 1000), b);
    }

    const onCrosshair = (param: { time?: Time }) => {
      if (typeof param.time === 'number') {
        const found = barBySec.get(param.time);
        if (found) {
          setHoverInfo({
            time: found.openTime,
            open: found.open,
            high: found.high,
            low: found.low,
            close: found.close,
            volume: found.volume,
            isClosed: found.isClosed,
          });
          return;
        }
      }
      setHoverInfo(null);
    };

    const onRangeChange = (range: { from: number; to: number } | null) => {
      if (!range) return;
      if (rsiChartRef.current) {
        rsiChartRef.current.timeScale().setVisibleLogicalRange(range);
      }
      if (macdChartRef.current) {
        macdChartRef.current.timeScale().setVisibleLogicalRange(range);
      }
      if (
        onLoadMoreHistory &&
        hasMoreHistory &&
        !loadingMoreHistory &&
        range.from < 10 &&
        allBars.length > 0 &&
        Date.now() - lastPaginateTimeRef.current > 2000
      ) {
        lastPaginateTimeRef.current = Date.now();
        onLoadMoreHistory(allBars[0].openTime);
      }
    };

    main.subscribeCrosshairMove(onCrosshair);
    main.timeScale().subscribeVisibleLogicalRangeChange(onRangeChange);
    return () => {
      main.unsubscribeCrosshairMove(onCrosshair);
      main.timeScale().unsubscribeVisibleLogicalRangeChange(onRangeChange);
    };
  }, [allBars, onLoadMoreHistory, hasMoreHistory, loadingMoreHistory, prefs.showRsi, prefs.showMacd]);

  // Populate data across all series
  useEffect(() => {
    const primary = primarySeriesRef.current;
    if (!primary || allBars.length === 0) return;

    if (prefs.chartType === 'candles') {
      (primary as ISeriesApi<'Candlestick'>).setData(
        allBars.map((b) => ({
          time: toUtcSec(b.openTime),
          open: b.open,
          high: b.high,
          low: b.low,
          close: b.close,
        }))
      );
    } else {
      (primary as ISeriesApi<'Line' | 'Area'>).setData(
        allBars.map((b) => ({
          time: toUtcSec(b.openTime),
          value: b.close,
        }))
      );
    }

    volumeSeriesRef.current?.setData(
      allBars.map((b) => ({
        time: toUtcSec(b.openTime),
        value: b.volume,
        color: b.close >= b.open ? 'rgba(16, 185, 129, 0.32)' : 'rgba(239, 68, 68, 0.32)',
      }))
    );

    const toLinePoints = (arr: Array<number | null>) =>
      arr
        .map((v, idx) => (v !== null && Number.isFinite(v) ? { time: toUtcSec(allBars[idx].openTime), value: v } : null))
        .filter((p): p is { time: UTCTimestamp; value: number } => p !== null);

    ema20Ref.current?.setData(toLinePoints(indicators.ema20));
    ema50Ref.current?.setData(toLinePoints(indicators.ema50));
    ema200Ref.current?.setData(toLinePoints(indicators.ema200));
    vwapRef.current?.setData(toLinePoints(indicators.vwap));
    bbUpperRef.current?.setData(toLinePoints(indicators.bb.upper));
    bbLowerRef.current?.setData(toLinePoints(indicators.bb.lower));

    if (rsiSeriesRef.current) {
      rsiSeriesRef.current.setData(toLinePoints(indicators.rsi));
    }
    if (macdLineRef.current && macdSignalRef.current && macdHistRef.current) {
      macdLineRef.current.setData(toLinePoints(indicators.macd.macd));
      macdSignalRef.current.setData(toLinePoints(indicators.macd.signal));
      macdHistRef.current.setData(
        indicators.macd.histogram
          .map((v, idx) =>
            v !== null && Number.isFinite(v)
              ? {
                  time: toUtcSec(allBars[idx].openTime),
                  value: v,
                  color: v >= 0 ? 'rgba(16, 185, 129, 0.55)' : 'rgba(239, 68, 68, 0.55)',
                }
              : null
          )
          .filter((p): p is { time: UTCTimestamp; value: number; color: string } => p !== null)
      );
    }
  }, [allBars, indicators, prefs.chartType, prefs.showRsi, prefs.showMacd]);

  // Signal overlays (Entry, SL, TP1/TP2/TP3, Invalidation) directly from published signal records
  useEffect(() => {
    const primary = primarySeriesRef.current;
    if (!primary) return;

    for (const line of priceLinesRef.current) {
      try {
        primary.removePriceLine(line);
      } catch {
        // already removed
      }
    }
    priceLinesRef.current = [];

    if (!prefs.showSignals || activeSignals.length === 0) return;

    for (const sig of activeSignals) {
      const addLine = (price: number, color: string, title: string, style: LineStyle) => {
        if (!Number.isFinite(price) || price <= 0) return;
        const pl = primary.createPriceLine({
          price,
          color,
          lineWidth: 1,
          lineStyle: style,
          axisLabelVisible: true,
          title,
        });
        priceLinesRef.current.push(pl);
      };

      const tag = `${sig.canonicalAssetId} ${sig.direction === 'LONG' ? 'L' : 'S'}`;
      addLine(sig.referenceEntry, '#38BDF8', `${tag} Entry`, LineStyle.Solid);
      addLine(sig.stopLossReference, '#EF4444', `${tag} SL`, LineStyle.Solid);
      for (const tgt of sig.targets) {
        addLine(tgt.price, '#10B981', `${tag} ${tgt.level} (${tgt.rrMultiple.toFixed(1)}R)`, LineStyle.Dashed);
      }
      if (sig.invalidationPrice !== sig.stopLossReference) {
        addLine(sig.invalidationPrice, '#F59E0B', `${tag} Inv`, LineStyle.Dotted);
      }
    }
  }, [activeSignals, prefs.showSignals, prefs.chartType]);

  // SMC event markers (BOS, CHOCH, Swings, FVG origins) linked to exact source candle timestamps
  useEffect(() => {
    const plugin = markersPluginRef.current;
    if (!plugin) return;
    if (!prefs.showSmc) {
      plugin.setMarkers([]);
      return;
    }

    const barSet = new Set(allBars.map((b) => Math.floor(b.openTime / 1000)));
    const markers: SeriesMarker<Time>[] = [];

    if (structure) {
      for (const ev of structure.events.slice(-12)) {
        const sec = Math.floor(ev.openTime / 1000);
        if (!barSet.has(sec)) continue;
        markers.push({
          time: sec as UTCTimestamp,
          position: ev.direction === 'BULLISH' ? 'belowBar' : 'aboveBar',
          color: ev.direction === 'BULLISH' ? '#10B981' : '#EF4444',
          shape: ev.direction === 'BULLISH' ? 'arrowUp' : 'arrowDown',
          text: `${ev.type}`,
        });
      }
      for (const sw of structure.swingPoints.slice(-10)) {
        const sec = Math.floor(sw.openTime / 1000);
        if (!barSet.has(sec)) continue;
        markers.push({
          time: sec as UTCTimestamp,
          position: sw.type === 'HIGH' ? 'aboveBar' : 'belowBar',
          color: '#94A3B8',
          shape: 'circle',
          text: sw.type === 'HIGH' ? 'SH' : 'SL',
        });
      }
    }

    for (const fvg of fvgs.slice(-4)) {
      const sec = Math.floor(fvg.openTime / 1000);
      if (!barSet.has(sec)) continue;
      markers.push({
        time: sec as UTCTimestamp,
        position: fvg.direction === 'BULLISH' ? 'belowBar' : 'aboveBar',
        color: '#2DD4BF',
        shape: 'square',
        text: 'FVG',
      });
    }

    markers.sort((a, b) => Number(a.time) - Number(b.time));
    plugin.setMarkers(markers);
  }, [allBars, structure, fvgs, prefs.showSmc, prefs.chartType]);

  const togglePref = (key: keyof ChartIndicatorPreferences) => {
    setPrefs((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const resetView = () => {
    mainChartRef.current?.timeScale().fitContent();
    rsiChartRef.current?.timeScale().fitContent();
    macdChartRef.current?.timeScale().fitContent();
  };

  const displayedBar = hoverInfo ?? (lastBar ? {
    time: lastBar.openTime,
    open: lastBar.open,
    high: lastBar.high,
    low: lastBar.low,
    close: lastBar.close,
    volume: lastBar.volume,
    isClosed: lastBar.isClosed,
  } : null);

  return (
    <div
      className={
        fullscreen
          ? 'fixed inset-0 z-50 bg-[#080E1A] p-4 flex flex-col gap-2 overflow-auto'
          : 'bg-[#0C1425] border border-[#1E2E4A] rounded p-3 space-y-2.5'
      }
    >
      {/* Top Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-[#1A2844] text-[11px]">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="font-semibold text-slate-100 tracking-wide">
            {symbol} · {exchange.toUpperCase()} · {timeframe}
          </span>
          <span
            className={`font-mono ${
              isFeedStale
                ? 'text-amber-300'
                : wsConnectionState === 'connected'
                  ? 'text-emerald-300'
                  : 'text-slate-400'
            }`}
          >
            {isFeedStale
              ? 'FEED STALE'
              : wsConnectionState === 'connected'
                ? liveTick?.transport === 'WEBSOCKET'
                  ? 'LIVE WS'
                  : 'LIVE REST'
                : 'SNAPSHOT'}
          </span>
          {barCountdownMs !== null && (
            <span className="font-mono tabular text-slate-400">
              Bar closes {formatCountdown(barCountdownMs)}
            </span>
          )}
          <span className="font-mono tabular text-slate-500">
            {closedBars.length} closed{timeline.activeForming ? ' + 1 forming' : ''}
          </span>
          {loadingMoreHistory && (
            <span className="font-mono text-teal-300">Loading history...</span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {(['candles', 'line', 'area'] as const).map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => setPrefs((p) => ({ ...p, chartType: t }))}
              className={`px-2 py-0.5 rounded capitalize cursor-pointer border ${
                prefs.chartType === t
                  ? 'bg-teal-600 border-teal-500 text-slate-950 font-semibold'
                  : 'bg-[#080E1A] border-[#1E2E4A] text-slate-400 hover:text-slate-200'
              }`}
            >
              {t}
            </button>
          ))}
          <button
            type="button"
            onClick={resetView}
            title="Reset zoom and scroll"
            className="p-1 bg-[#080E1A] border border-[#1E2E4A] hover:border-slate-500 text-slate-300 rounded cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setFullscreen((v) => !v)}
            title={fullscreen ? 'Exit full screen' : 'Full screen'}
            className="p-1 bg-[#080E1A] border border-[#1E2E4A] hover:border-slate-500 text-slate-300 rounded cursor-pointer"
          >
            {fullscreen ? <Minimize2 className="w-3.5 h-3.5" /> : <Maximize2 className="w-3.5 h-3.5" />}
          </button>
        </div>
      </div>

      {/* Indicator & Overlay Toggles + OHLC Readout */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <div className="flex flex-wrap items-center gap-1">
          {(
            [
              ['showEma20', 'EMA20'],
              ['showEma50', 'EMA50'],
              ['showEma200', 'EMA200'],
              ['showVwap', 'VWAP'],
              ['showBb', 'BB'],
              ['showVolume', 'Vol'],
              ['showRsi', 'RSI(14)'],
              ['showMacd', 'MACD'],
              ['showSignals', `Signals${activeSignals.length ? ` (${activeSignals.length})` : ''}`],
              ['showSmc', 'SMC'],
            ] as Array<[keyof ChartIndicatorPreferences, string]>
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => togglePref(key)}
              className={`px-2 py-0.5 rounded border cursor-pointer whitespace-nowrap ${
                prefs[key]
                  ? 'bg-[#13253E] border-teal-500/50 text-teal-200'
                  : 'bg-[#080E1A] border-[#1A2844] text-slate-500 hover:text-slate-300'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {displayedBar && (
          <div className="flex flex-wrap items-center gap-2 font-mono tabular text-[11px] text-slate-300">
            <span className="text-slate-500">{formatTimestamp(displayedBar.time, timezone)}</span>
            <span>O {formatPrice(displayedBar.open)}</span>
            <span>H {formatPrice(displayedBar.high)}</span>
            <span>L {formatPrice(displayedBar.low)}</span>
            <span className={displayedBar.close >= displayedBar.open ? 'text-emerald-400' : 'text-rose-400'}>
              C {formatPrice(displayedBar.close)}
            </span>
            {!displayedBar.isClosed && <span className="text-amber-300">(FORMING)</span>}
          </div>
        )}
      </div>

      {/* Exchange / Timeframe Consistency Warning Banner */}
      {prefs.showSignals &&
        signalChecks.some((sc) => sc.consistency.warnings.length > 0) && (
          <div className="bg-amber-950/35 border border-amber-500/40 rounded px-3 py-1.5 text-[11px] text-amber-200 space-y-0.5">
            {signalChecks.flatMap((sc) =>
              sc.consistency.warnings.map((w, idx) => <div key={`${sc.signal.signalId}-${idx}`}>{w}</div>)
            )}
          </div>
        )}

      {/* Main Chart Container */}
      {allBars.length === 0 ? (
        <div className="h-72 flex items-center justify-center bg-[#080E1A] border border-[#1A2844] rounded text-xs text-slate-400">
          No OHLCV candles available for {symbol} on {exchange.toUpperCase()} ({timeframe}).
        </div>
      ) : (
        <div className="space-y-1">
          <div ref={mainContainerRef} className="w-full rounded overflow-hidden border border-[#1A2844]" />
          {prefs.showRsi && (
            <div className="border border-[#1A2844] rounded overflow-hidden">
              <div className="px-2 py-0.5 bg-[#0A1120] border-b border-[#15223D] flex items-center justify-between text-[10px] font-mono text-slate-400">
                <span>RSI (14) · Strategy Pullback Gates: LONG &lt; 45 | SHORT &gt; 55 (Closed Bars)</span>
                <span className="tabular text-slate-200">
                  {latestClosedRsi !== null && latestClosedRsi !== undefined ? latestClosedRsi.toFixed(2) : 'N/A'}
                </span>
              </div>
              <div ref={rsiContainerRef} className="w-full" />
            </div>
          )}
          {prefs.showMacd && (
            <div className="border border-[#1A2844] rounded overflow-hidden">
              <div className="px-2 py-0.5 bg-[#0A1120] border-b border-[#15223D] flex items-center justify-between text-[10px] font-mono text-slate-400">
                <span>MACD (12, 26, 9)</span>
                <span className="tabular text-slate-200">
                  Hist {latestClosedMacd !== null && latestClosedMacd !== undefined ? latestClosedMacd.toFixed(4) : 'N/A'}
                </span>
              </div>
              <div ref={macdContainerRef} className="w-full" />
            </div>
          )}
        </div>
      )}

      {/* Published Signal Overlay Summary Strip (strictly read-only, never recalculated) */}
      {prefs.showSignals && signalChecks.length > 0 && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2 pt-1">
          {signalChecks.map(({ signal, consistency }) => (
            <button
              key={signal.signalId}
              type="button"
              onClick={() => onSelectSignal?.(signal)}
              className="text-left bg-[#080E1A] hover:bg-[#0F1B30] border border-[#1E2E4A] rounded p-2.5 text-[11px] space-y-1 cursor-pointer"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-slate-100">
                  {signal.canonicalAssetId} {signal.direction} · {signal.preferredExchange.toUpperCase()} ({signal.timeframe})
                </span>
                <span className="font-mono text-teal-300">{signal.state}</span>
              </div>
              <div className="font-mono tabular text-slate-300">
                Entry {formatPrice(signal.referenceEntry)} · SL {formatPrice(signal.stopLossReference)} · T3 {formatPrice(signal.primaryTargetPrice)} · 1:{signal.riskRewardRatio.toFixed(2)}
                {consistency.unrealizedMovePct !== null && (
                  <span className={consistency.unrealizedMovePct >= 0 ? ' text-emerald-400' : ' text-rose-400'}>
                    {' '}({consistency.unrealizedMovePct >= 0 ? '+' : ''}{consistency.unrealizedMovePct.toFixed(2)}%)
                  </span>
                )}
              </div>
            </button>
          ))}
        </div>
      )}

      {/* Mandatory TradingView Lightweight Charts Apache 2.0 Attribution */}
      <div className="flex items-center justify-between text-[10px] text-slate-500 pt-1">
        <span>
          Indicators computed with exact strategy-engine parity (closed-bar math). Published signal levels are read-only.
        </span>
        <a
          href="https://www.tradingview.com/"
          target="_blank"
          rel="noopener noreferrer"
          className="text-slate-400 hover:text-teal-300 underline"
        >
          Charting by TradingView Lightweight Charts
        </a>
      </div>
    </div>
  );
};
